import type pg from 'pg';
import { AccountError } from '../../shared/account/index.ts';
import { groupArchiveRecipientId } from '../../shared/openmls-pilot/group-archive.ts';
import {
  protectedGroupOnceManifest,
  verifyGroupOnceBundle,
} from '../../shared/openmls-pilot/group-view-once.ts';
import type { ProtectedGroupIndexRecord } from '../../shared/openmls-pilot/group-index.ts';

export interface ProtectedOnceAudience {
  cut: string;
  grants: ReadonlyMap<string, string>;
}
const stale = () =>
  new AccountError(
    409,
    'Protected view-once audience changed.',
    'stale-send-material',
  );

function assertCurrentScope(
  manifest: ReturnType<typeof protectedGroupOnceManifest>,
  packet: ProtectedGroupIndexRecord,
  audience: ProtectedOnceAudience,
) {
  if (
    manifest.cut !== audience.cut ||
    manifest.senderDevice !== packet.deviceId ||
    manifest.head !== packet.head
  )
    throw stale();
}

/** The caller holds group and device-directory locks; grants must cover the current eligible devices exactly. */
export async function assertProtectedGroupOnceAttachment(
  client: Pick<pg.PoolClient, 'query'>,
  packet: ProtectedGroupIndexRecord,
  audience: ProtectedOnceAudience,
) {
  const result = await client.query<{ manifest: unknown }>(
    'SELECT manifest FROM hash_talk.group_view_once_payloads WHERE id=$1 AND group_id=$2 AND hash=$3 AND ready AND NOT attached FOR UPDATE',
    [packet.id, packet.groupId, packet.viewOnce?.hash],
  );
  const row = result.rows[0];
  if (!row) throw stale();
  const manifest = protectedGroupOnceManifest(row.manifest);
  assertCurrentScope(manifest, packet, audience);
  const deliveries = await client.query<{ key: unknown }>(
    'SELECT key FROM hash_talk.group_view_once_deliveries WHERE message_id=$1 AND consumed_at IS NULL',
    [packet.id],
  );
  if (deliveries.rows.length !== manifest.recipients.length) throw stale();
  const expected = new Map(audience.grants);
  for (const { key } of deliveries.rows) {
    const bundle = await verifyGroupOnceBundle(manifest, key);
    for (const grant of bundle.grants) {
      const id = groupArchiveRecipientId(grant);
      if (expected.get(id) !== grant.keyHash) throw stale();
      expected.delete(id);
    }
  }
  if (expected.size) throw stale();
}
