import type { PoolClient } from 'pg';
import { AccountError } from '../../shared/account/index.ts';
import type { ProtectedManifest } from '../../shared/openmls-pilot/protected-delivery.ts';
import { assertDirectRelationTarget } from '../database/index.ts';
import type { RelationTarget } from '../database/index.ts';

/** Validate authenticated action metadata under the same participant locks as admission. */
export async function assertProtectedRelation(
  client: PoolClient,
  manifest: ProtectedManifest,
) {
  const { relation, scope } = manifest;
  if (!relation) return;
  assertActionShape(manifest);
  const { rows } = await client.query<RelationTarget>(
    `SELECT sender,recipient,hash,kind,copy->'manifest' ? 'relation' AS relation,copy->'manifest' ? 'viewOnceHash' AS "viewOnce" FROM openmls_pilot.protected_deliveries WHERE id=$1 AND deletion IS NULL
  UNION ALL SELECT sender,recipient,hash,kind,relation IS NOT NULL AS relation,body ? 'viewOnce' AS "viewOnce" FROM hash_talk.message_packets WHERE id=$1 AND body IS NOT NULL`,
    [relation.id],
  );
  if (rows.length > 1)
    throw new AccountError(409, 'Original message identity is ambiguous.');
  assertDirectRelationTarget(
    {
      sender: scope.senderAccount,
      recipient: scope.recipientAccount,
      kind: 'text',
      relation,
    },
    rows[0] ?? null,
  );
  const removed = await client.query(
    "SELECT 1 FROM hash_talk.personal_removals WHERE account_id=$1 AND kind='message' AND id=$2",
    [scope.senderAccount, relation.id],
  );
  if (removed.rowCount)
    throw new AccountError(
      410,
      'Original message removed from the personal vault.',
    );
  const count = await client.query<{ count: number }>(
    `SELECT ((SELECT count(*) FROM openmls_pilot.protected_deliveries WHERE copy->'manifest' ? 'relation' AND copy->'manifest'->'relation'->>'id'=$1)+(SELECT count(*) FROM hash_talk.message_packets WHERE relation->>'id'=$1))::integer AS count`,
    [relation.id],
  );
  if ((count.rows[0]?.count ?? 0) >= 64)
    throw new AccountError(
      413,
      'This message reached 64 changes; send a new message.',
    );
}

function assertActionShape(manifest: ProtectedManifest): void {
  if (
    manifest.viewOnceHash ||
    manifest.mediaHash ||
    manifest.bodyKind === 'profile'
  )
    throw new AccountError(403, 'Change not allowed.');
}
