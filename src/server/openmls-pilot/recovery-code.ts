import {
  AccountError,
  base64,
  keys,
  requireWalletSession,
} from '../../shared/account/index.ts';
import type { AccountSession } from '../../shared/account/index.ts';
import type { PilotSuite } from '../../shared/openmls-pilot/index.ts';
import { fingerprint, verify } from '../../shared/devices/index.ts';
import {
  pilotPublicKeyBytes,
  pilotSignatureBytes,
} from '../../shared/openmls-pilot/index.ts';
import type { PilotSignatureVerifier } from '../../shared/openmls-pilot/device-binding.ts';
import {
  recoveryCodeStatement,
  signedRecoveryCodeUpdate,
} from '../../shared/openmls-pilot/recovery-code.ts';
import type {
  ContactStore,
  DeviceStore,
  MessageStore,
} from '../database/index.ts';
import {
  currentRecoveryCode,
  saveRecoveryCode,
} from './recovery-code-store.ts';

type Dependencies = {
  contacts: Pick<ContactStore, 'withMessageAuthority'>;
  devices: Pick<DeviceStore, 'currentInTransaction'>;
  verifyIdentity: PilotSignatureVerifier;
  writeSuite: PilotSuite;
  quota: Pick<MessageStore, 'assertProtectedQuota'>;
};

export function createRecoveryCodeOperations(dependencies: Dependencies) {
  const { contacts } = dependencies;
  return {
    status(session: AccountSession, data: Record<string, unknown>) {
      keys(data, ['operation', 'directory']);
      const directory = fingerprint(data['directory']);
      return contacts.withMessageAuthority(
        { session, directory },
        async (client) => ({
          current:
            (await currentRecoveryCode(client, session.accountId))?.reference ??
            null,
        }),
      );
    },
    save(session: AccountSession, data: Record<string, unknown>) {
      return updateCode(dependencies, session, data);
    },
  };
}

async function updateCode(
  { contacts, devices, verifyIdentity, writeSuite, quota }: Dependencies,
  session: AccountSession,
  data: Record<string, unknown>,
) {
  requireWalletSession(session);
  keys(data, ['operation', 'update']);
  const { body, directoryProof, identityProof } =
    await signedRecoveryCodeUpdate(data['update']);
  const { reference } = body.capsule;
  if (reference.accountId !== session.accountId)
    throw new AccountError(
      403,
      'Recovery code account differs from the active session.',
    );
  const statement = recoveryCodeStatement(body);
  if (
    !verifyIdentity(
      base64(reference.identityKey, pilotPublicKeyBytes),
      new TextEncoder().encode(statement),
      base64(identityProof, pilotSignatureBytes),
    )
  )
    throw new AccountError(403, 'Recovery code identity proof rejected.');
  await contacts.withMessageAuthority(
    { session, directory: body.directory },
    async (client) => {
      const directory = await devices.currentInTransaction(
        client,
        session.accountId,
      );
      const device = directory.devices.find(
        ({ id }) => id === session.deviceId,
      );
      if (!device)
        throw new AccountError(403, 'Recovery code device is unauthorized.');
      await verify(device.signing, directoryProof, statement);
      const changed = await saveRecoveryCode(client, body, writeSuite, {
        directory: body.directory,
        revision: directory.revision,
        deviceId: session.deviceId,
        previous: body.previous,
        reference,
        directoryProof,
        identityProof,
      });
      if (changed)
        await quota.assertProtectedQuota(
          client,
          session.accountId,
          session.accountId,
        );
    },
  );
  return { id: reference.id };
}
