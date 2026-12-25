import type { PoolClient } from 'pg';
import { AccountError } from '../../shared/account/index.ts';
import {
  protectedDirectOnceHash,
  protectedDirectOnceManifest,
} from '../../shared/openmls-pilot/direct-view-once.ts';
import type { ProtectedManifest } from '../../shared/openmls-pilot/protected-delivery.ts';

const stale = () =>
  new AccountError(
    409,
    'Protected view-once audience changed.',
    'stale-send-material',
  );

type Query = Pick<PoolClient, 'query'>;
export interface ProtectedOnceParent {
  /** Whether this account may reserve a protected view-once item. */
  allows(account: string): boolean;
  exists(
    client: Query,
    input: { id: string; hash: string; sender: string; recipient: string },
  ): Promise<boolean>;
}

/** The caller holds both current participant directory locks. */
async function attachProtectedOnce(
  client: Query,
  manifest: ProtectedManifest,
  recipientRoot: string,
  kind: 'private' | 'public',
) {
  const { scope, viewOnceHash } = manifest;
  if (!viewOnceHash) throw stale();
  const result = await client.query<{ header: unknown }>(
    `SELECT header FROM hash_talk.view_once_payloads WHERE id=$1 AND scope=$5 AND sender_actor=$2 AND recipient_actor=$3 AND hash=$4 AND ready AND NOT attached AND consumed_at IS NULL FOR UPDATE`,
    [scope.id, scope.senderAccount, scope.recipientAccount, viewOnceHash, kind],
  );
  if (!result.rows[0]) throw stale();
  const header = protectedDirectOnceManifest(result.rows[0].header);
  if (
    header.scope !== kind ||
    (await protectedDirectOnceHash(header)) !== viewOnceHash ||
    header.senderDevice !== scope.senderDevice ||
    header.senderDirectory !== manifest.senderDirectory ||
    header.recipientDirectory !== manifest.recipientDirectory
  )
    throw stale();
  assertOnceGrants(header, manifest, recipientRoot);
  await client.query(
    'UPDATE hash_talk.view_once_payloads SET attached=true WHERE id=$1',
    [scope.id],
  );
}

export function attachProtectedDirectOnce(
  client: Query,
  manifest: ProtectedManifest,
  recipientRoot: string,
) {
  return attachProtectedOnce(client, manifest, recipientRoot, 'private');
}
export function attachProtectedHandleOnce(
  client: Query,
  manifest: ProtectedManifest,
  recipientRoot: string,
) {
  return attachProtectedOnce(client, manifest, recipientRoot, 'public');
}
export async function removeProtectedDirectOnce(
  client: Query,
  input: { id: string; sender: string; recipient: string },
) {
  await client.query(
    `DELETE FROM hash_talk.view_once_payloads WHERE id=$1 AND scope='private' AND sender=$2 AND recipient=$3`,
    [input.id, input.sender, input.recipient],
  );
}

function assertOnceGrants(
  header: ReturnType<typeof protectedDirectOnceManifest>,
  manifest: ProtectedManifest,
  recipientRoot: string,
) {
  const { scope } = manifest;
  const expected = new Map<string | null, string>([[null, recipientRoot]]);
  for (const grant of manifest.grants)
    if (grant.accountId === scope.recipientAccount)
      expected.set(grant.deviceId, grant.keyHash);
  for (const grant of header.bundle.grants) {
    if (
      grant.accountId !== scope.recipientAccount ||
      expected.get(grant.deviceId) !== grant.keyHash
    )
      throw stale();
    expected.delete(grant.deviceId);
  }
  if (expected.size) throw stale();
}
