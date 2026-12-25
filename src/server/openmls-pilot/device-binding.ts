import type { PoolClient } from 'pg';
import { AccountError, keys } from '../../shared/account/index.ts';
import type { AccountSession } from '../../shared/account/index.ts';
import {
  directoryEvent,
  eventHash,
  fingerprint,
  verify as verifyDirectorySignature,
} from '../../shared/devices/index.ts';
import type { DirectoryEvent } from '../../shared/devices/index.ts';
import { recoveryCodeStatement } from '../../shared/openmls-pilot/recovery-code.ts';
import { archiveAccessStatement } from '../../shared/openmls-pilot/archive-access.ts';
import { recoveryProofRequired } from '../../shared/openmls-pilot/index.ts';
import type { ArchiveAccess } from '../../shared/openmls-pilot/archive-access.ts';
import {
  pilotDeviceBinding,
  verifyDeviceProofs,
  verifyPilotDeviceBinding,
} from '../../shared/openmls-pilot/device-binding.ts';
import type {
  PilotDeviceBinding,
  PilotSignatureVerifier,
} from '../../shared/openmls-pilot/device-binding.ts';
import type { PilotDeviceIdentity } from '../../shared/openmls-pilot/device-binding.ts';
import type {
  ContactStore,
  DeviceStore,
  MessageStore,
} from '../database/index.ts';
import type { PilotStore } from './store.ts';
import { syncDevicePackages } from './device-package-store.ts';
import { currentRecoveryProof } from './recovery-code-store.ts';
import {
  offeredPackageLimit,
  packageHashes,
  retainedPackageLimit,
} from '../../shared/openmls-pilot/device-package-pool.ts';

interface BindingAuthority {
  contacts: Pick<ContactStore, 'withMessageAuthority'>;
  devices: Pick<DeviceStore, 'current' | 'firstAuthorizationInTransaction'>;
  store: Pick<PilotStore, 'hasDeviceInTransaction'>;
  verify: PilotSignatureVerifier;
  quota: Pick<MessageStore, 'assertProtectedQuota'>;
}

/** Saving a code already proved possession of the messaging identity, so the
 * device that saved the current one never has to enter it. The signature is
 * checked against the device's own key because clients choose device IDs. */
async function savedCurrentCode(
  client: PoolClient,
  directory: DirectoryEvent,
  { accountId, deviceId }: PilotDeviceIdentity,
): Promise<boolean> {
  const proof = await currentRecoveryProof(client, accountId);
  const device = directory.devices.find(({ id }) => id === deviceId);
  if (!device || proof?.deviceId !== deviceId) return false;
  await verifyDirectorySignature(
    device.signing,
    proof.directoryProof,
    recoveryCodeStatement({
      directory: proof.directory,
      previous: proof.previous,
      capsule: { reference: proof.reference },
    }),
  );
  return true;
}

async function requirePilotEnrollment(
  { devices, store }: Pick<BindingAuthority, 'devices' | 'store'>,
  client: PoolClient,
  identity: PilotDeviceIdentity,
  directory: DirectoryEvent,
): Promise<void> {
  const { accountId, deviceId } = identity;
  if (await store.hasDeviceInTransaction(client, accountId, deviceId)) return;
  const event = await devices.firstAuthorizationInTransaction(
    client,
    accountId,
    deviceId,
  );
  if (event?.kind === 'initialize') return;
  if (
    event?.kind === 'link' &&
    (await store.hasDeviceInTransaction(client, accountId, event.signer))
  )
    return;
  if (await savedCurrentCode(client, directory, identity)) return;
  throw new AccountError(403, recoveryProofRequired);
}

async function bindingDirectory(
  devices: BindingAuthority['devices'],
  session: AccountSession,
  body: PilotDeviceIdentity,
) {
  if (
    body.accountId !== session.accountId ||
    body.deviceId !== session.deviceId
  )
    throw new AccountError(403, 'Experimental device binding scope mismatch.');
  const row = await devices.current(session.accountId);
  if (!row)
    throw new AccountError(403, 'Experimental device directory missing.');
  return directoryEvent(row.event);
}

export function registerPilotDevices({
  contacts,
  devices,
  store,
  verify,
  quota,
}: BindingAuthority & { store: Pick<PilotStore, 'bindDevice'> }) {
  return async (session: AccountSession, binding: PilotDeviceBinding) => {
    const { body } = binding;
    const directory = await bindingDirectory(devices, session, body);
    await verifyPilotDeviceBinding(binding, directory, verify);
    await contacts.withMessageAuthority(
      { session, directory: body.directory },
      async (client) => {
        await requirePilotEnrollment(
          { devices, store },
          client,
          body,
          directory,
        );
        if (await store.bindDevice(client, binding))
          await quota.assertProtectedQuota(
            client,
            session.accountId,
            session.accountId,
          );
      },
    );
    return { status: 'bound' };
  };
}

export function registerPilotArchive({
  contacts,
  devices,
  store,
  verify,
  quota,
  announce,
}: BindingAuthority & {
  store: Pick<PilotStore, 'bindArchive'>;
  /** Everyone whose messages waited for this device. */
  announce: (client: PoolClient, accountId: string) => Promise<void>;
}) {
  return async (session: AccountSession, access: ArchiveAccess) => {
    const directory = await bindingDirectory(devices, session, access.body);
    if (access.body.directory !== (await eventHash(directory)))
      throw new AccountError(
        409,
        'Experimental device binding directory changed.',
      );
    await verifyDeviceProofs(
      access,
      directory,
      verify,
      await archiveAccessStatement(access.body),
    );
    await contacts.withMessageAuthority(
      { session, directory: access.body.directory },
      async (client) => {
        await requirePilotEnrollment(
          { devices, store },
          client,
          access.body,
          directory,
        );
        if (!(await store.bindArchive(client, access))) return;
        await quota.assertProtectedQuota(
          client,
          session.accountId,
          session.accountId,
        );
        await announce(client, session.accountId);
      },
    );
    return { status: 'bound' };
  };
}

export function registerPilotDevicePool({
  contacts,
  devices,
  verify,
  quota,
}: BindingAuthority) {
  return async (session: AccountSession, data: Record<string, unknown>) => {
    keys(data, ['operation', 'directory', 'known', 'bindings']);
    const directory = fingerprint(data['directory']);
    const known = packageHashes(data['known'], retainedPackageLimit);
    const raw = data['bindings'];
    if (!Array.isArray(raw) || raw.length > offeredPackageLimit)
      throw new AccountError(400, 'Invalid experimental KeyPackage pool.');
    const bindings = raw.map(pilotDeviceBinding);
    if (bindings.length) {
      const current = await bindingDirectory(
        devices,
        session,
        bindings[0]!.body,
      );
      for (const binding of bindings) {
        const { body } = binding;
        if (
          body.deviceId !== session.deviceId ||
          body.accountId !== session.accountId ||
          body.directory !== directory
        )
          throw new AccountError(
            403,
            'Experimental device binding scope mismatch.',
          );
        await verifyPilotDeviceBinding(binding, current, verify);
      }
    }
    return contacts.withMessageAuthority(
      { session, directory },
      async (client) => {
        const result = await syncDevicePackages(client, {
          session,
          directory,
          known,
          bindings,
        });
        if (result.added)
          await quota.assertProtectedQuota(
            client,
            session.accountId,
            session.accountId,
          );
        return { active: result.active, consumed: result.consumed };
      },
    );
  };
}
