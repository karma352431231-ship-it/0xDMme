import { AccountError, base64, keys } from '../../shared/account/index.ts';
import type { AccountSession } from '../../shared/account/index.ts';
import {
  canonical,
  digest,
  eventHash,
  fingerprint,
  verify,
} from '../../shared/devices/index.ts';
import {
  archiveAccess,
  archiveAccessStatement,
} from '../../shared/openmls-pilot/archive-access.ts';
import type { ArchiveAccess } from '../../shared/openmls-pilot/archive-access.ts';
import { verifyDeviceProofs } from '../../shared/openmls-pilot/device-binding.ts';
import type { PilotSignatureVerifier } from '../../shared/openmls-pilot/device-binding.ts';
import { handleIdentityCapsule } from '../../shared/openmls-pilot/handle-identity.ts';
import type { HandleIdentityCapsule } from '../../shared/openmls-pilot/handle-identity.ts';
import {
  pilotPublicKeyBytes,
  pilotSignatureBytes,
} from '../../shared/openmls-pilot/index.ts';
import { recoveryCodeStatement } from '../../shared/openmls-pilot/recovery-code.ts';
import type { RecoveryCodeProof } from '../../shared/openmls-pilot/recovery-code.ts';
import type {
  SocialContext,
  SocialCryptoStore,
  SocialDmStore,
} from '../database/index.ts';
import type { ProtectedAccounts } from './protected-accounts.ts';

interface HandleIdentityAuthority {
  social: Pick<
    SocialDmStore,
    'withActor' | 'withActorRead' | 'limits' | 'announceRecipient'
  >;
  crypto: Pick<SocialCryptoStore, 'ready' | 'ownDevice'>;
  verifier: PilotSignatureVerifier;
}

export async function privateRecovery(
  context: SocialContext,
): Promise<RecoveryCodeProof> {
  const { accountId, deviceId } = context.authority.session;
  const { rows } = await context.client.query<{
    recovery_proof: RecoveryCodeProof | null;
  }>(
    `SELECT a.recovery_proof FROM hash_talk.protected_accounts a JOIN hash_talk.protected_devices d ON d.account_id=a.account_id AND d.device_id=$2 WHERE a.account_id=$1`,
    [accountId, deviceId],
  );
  const root = rows[0]?.recovery_proof;
  if (!root)
    throw new AccountError(
      403,
      'Private protected messaging authorization is required.',
    );
  return root;
}

export async function storedIdentity(
  context: SocialContext,
): Promise<HandleIdentityCapsule | null> {
  const { rows } = await context.client.query<{
    record: HandleIdentityCapsule;
  }>(
    'SELECT record FROM hash_talk.protected_handle_identities WHERE profile_id=$1 AND account_id=$2',
    [context.actor.id, context.authority.session.accountId],
  );
  return rows[0]?.record ?? null;
}

async function validateIdentity(input: {
  dependencies: HandleIdentityAuthority;
  context: SocialContext;
  record: HandleIdentityCapsule;
  root: RecoveryCodeProof;
}) {
  const { dependencies, context, record, root } = input;
  const current = await dependencies.crypto.ready(context);
  const alias = await dependencies.crypto.ownDevice(context);
  const { proof, capsule } = record;
  const signer = current.devices.find(({ id }) => id === alias);
  if (
    !signer ||
    proof.reference.accountId !== context.actor.id ||
    proof.deviceId !== alias ||
    proof.revision !== current.revision ||
    proof.directory !== (await eventHash(current)) ||
    record.privateKeyHash !== (await digest(root.reference.archiveKey))
  )
    throw new AccountError(409, 'Handle identity authority changed.');
  if (
    proof.reference.archiveKey === root.reference.archiveKey ||
    proof.reference.identityKey === root.reference.identityKey
  )
    throw new AccountError(403, 'Handle messaging requires independent keys.');
  const statement = recoveryCodeStatement({
    directory: proof.directory,
    previous: null,
    capsule,
  });
  await verify(signer.signing, proof.directoryProof, statement);
  if (
    !dependencies.verifier(
      base64(proof.reference.identityKey, pilotPublicKeyBytes),
      new TextEncoder().encode(statement),
      base64(proof.identityProof, pilotSignatureBytes),
    )
  )
    throw new AccountError(403, 'Handle recovery identity proof rejected.');
}

async function saveIdentity(
  dependencies: HandleIdentityAuthority,
  context: SocialContext,
  record: HandleIdentityCapsule,
) {
  const root = await privateRecovery(context);
  const existing = await storedIdentity(context);
  if (existing) return existing;
  await validateIdentity({ dependencies, context, record, root });
  await context.client.query(
    'INSERT INTO hash_talk.protected_handle_identities(profile_id,account_id,record) VALUES($1,$2,$3)',
    [context.actor.id, context.authority.session.accountId, record],
  );
  await dependencies.social.limits(context);
  return record;
}

async function bindArchive(
  dependencies: HandleIdentityAuthority,
  context: SocialContext,
  access: ArchiveAccess,
) {
  await privateRecovery(context);
  if (!(await storedIdentity(context)))
    throw new AccountError(409, 'Handle recovery identity is unavailable.');
  const directory = await dependencies.crypto.ready(context);
  const alias = await dependencies.crypto.ownDevice(context);
  const { body } = access;
  if (
    body.accountId !== context.actor.id ||
    body.deviceId !== alias ||
    body.directory !== (await eventHash(directory))
  )
    throw new AccountError(409, 'Handle device authority changed.');
  await verifyDeviceProofs(
    access,
    directory,
    dependencies.verifier,
    await archiveAccessStatement(body),
  );
  const privateKey = await context.client.query(
    `SELECT 1 FROM hash_talk.protected_archive_access WHERE record->'body'->>'archiveKey'=$1 OR record->'body'->>'signingKey'=$2`,
    [body.archiveKey, body.signingKey],
  );
  if (privateKey.rowCount)
    throw new AccountError(403, 'Handle device keys must be independent.');
  const changed = await context.client.query(
    'INSERT INTO hash_talk.protected_handle_archive_access(profile_id,account_id,device_id,record) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
    [context.actor.id, context.authority.session.accountId, alias, access],
  );
  const { rows } = await context.client.query<{ record: ArchiveAccess }>(
    'SELECT record FROM hash_talk.protected_handle_archive_access WHERE profile_id=$1 AND device_id=$2',
    [context.actor.id, alias],
  );
  const persisted = rows[0]?.record.body;
  if (
    !persisted ||
    canonical([persisted.archiveKey, persisted.signingKey]) !==
      canonical([body.archiveKey, body.signingKey])
  )
    throw new AccountError(409, 'Handle device identity is already bound.');
  if (changed.rowCount) {
    await dependencies.social.limits(context);
    await dependencies.social.announceRecipient(context);
  }
  return { status: 'bound' };
}

export function createHandleIdentityOperations(
  dependencies: HandleIdentityAuthority,
) {
  return async (session: AccountSession, data: Record<string, unknown>) => {
    const directory = fingerprint(data['directory']);
    const authority = { session, directory };
    switch (data['operation']) {
      case 'handle-protected-identity':
        keys(data, ['operation', 'directory']);
        return dependencies.social.withActorRead(authority, async (context) => {
          await privateRecovery(context);
          return storedIdentity(context);
        });
      case 'handle-protected-identity-save': {
        keys(data, ['operation', 'directory', 'record']);
        const record = await handleIdentityCapsule(data['record']);
        return dependencies.social.withActor(authority, (context) =>
          saveIdentity(dependencies, context, record),
        );
      }
      case 'handle-protected-bind':
        keys(data, ['operation', 'directory', 'access']);
        return dependencies.social.withActor(authority, (context) =>
          bindArchive(dependencies, context, archiveAccess(data['access'])),
        );
      default:
        throw new AccountError(
          404,
          'Protected handle operation is unavailable.',
        );
    }
  };
}

export function isHandleIdentityOperation(operation: unknown): boolean {
  return [
    'handle-protected-identity',
    'handle-protected-identity-save',
    'handle-protected-bind',
  ].includes(String(operation));
}

export function createProtectedHandlePolicy(accounts: ProtectedAccounts) {
  return {
    async register(context: SocialContext) {
      if (await storedIdentity(context)) await privateRecovery(context);
    },
    /** The earlier handle format is closed for protected accounts. */
    publish: (context: SocialContext) =>
      accounts.includes(context.authority.session.accountId)
        ? Promise.reject(
            new AccountError(409, 'Protected handle messaging is required.'),
          )
        : Promise.resolve(),
  };
}
