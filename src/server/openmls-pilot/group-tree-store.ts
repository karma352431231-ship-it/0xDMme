import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { AccountError, encode } from '../../shared/account/index.ts';
import type { GroupTreeBlockRef } from '../../shared/openmls-pilot/group-tree.ts';

type TreeStageScope = { id: string; groupId: string };
type TreeBlockScope = TreeStageScope & { hash: string };

function unavailable() {
  return new AccountError(404, 'Experimental group tree block unavailable.');
}

/** Immutable ciphertext blocks belong to one group. Stage references decide
 * which accepted versions can release them; a bare hash is not an authority. */
export class GroupTreeStore {
  async reserve(
    client: PoolClient,
    scope: TreeStageScope,
    blocks: GroupTreeBlockRef[],
  ): Promise<void> {
    const values = JSON.stringify(blocks);
    await client.query(
      `INSERT INTO hash_talk.protected_group_tree_blocks(group_id,hash,bytes)
       SELECT $1,hash,bytes FROM jsonb_to_recordset($2::jsonb) AS r(hash text,bytes integer)
       ON CONFLICT DO NOTHING`,
      [scope.groupId, values],
    );
    const inserted = await client.query(
      `INSERT INTO hash_talk.protected_group_tree_stage_blocks(stage,group_id,hash)
       SELECT $1,b.group_id,b.hash
       FROM jsonb_to_recordset($3::jsonb) AS r(hash text,bytes integer)
       JOIN hash_talk.protected_group_tree_blocks b
         ON b.group_id=$2 AND b.hash=r.hash AND b.bytes=r.bytes`,
      [scope.id, scope.groupId, values],
    );
    if (inserted.rowCount !== blocks.length)
      throw new AccountError(
        409,
        'Protected group tree block references differ.',
      );
  }

  async missing(client: PoolClient, scope: TreeStageScope): Promise<string[]> {
    const { rows } = await client.query<{ hash: string }>(
      `SELECT b.hash FROM hash_talk.protected_group_tree_stage_blocks r
       JOIN hash_talk.protected_group_tree_blocks b USING(group_id,hash)
       WHERE r.stage=$1 AND r.group_id=$2 AND b.payload IS NULL ORDER BY b.hash`,
      [scope.id, scope.groupId],
    );
    return rows.map(({ hash }) => hash);
  }

  async write(
    client: PoolClient,
    scope: TreeBlockScope,
    bytes: Uint8Array<ArrayBuffer>,
  ) {
    const ref = await this.block(client, scope);
    if (
      ref.bytes !== bytes.length ||
      createHash('sha256').update(bytes).digest('hex') !== scope.hash
    )
      throw new AccountError(400, 'Protected group tree block differs.');
    if (!ref.stored)
      await client.query(
        `UPDATE hash_talk.protected_group_tree_blocks SET payload=$3
         WHERE group_id=$1 AND hash=$2 AND payload IS NULL`,
        [scope.groupId, scope.hash, Buffer.from(bytes)],
      );
    return { hash: scope.hash };
  }

  async read(client: PoolClient, scope: TreeBlockScope) {
    const {
      rows: [row],
    } = await client.query<{ payload: Buffer | null }>(
      `SELECT b.payload FROM hash_talk.protected_group_tree_stage_blocks r
       JOIN hash_talk.protected_group_tree_blocks b USING(group_id,hash)
       WHERE r.stage=$1 AND r.group_id=$2 AND r.hash=$3`,
      [scope.id, scope.groupId, scope.hash],
    );
    if (!row?.payload) throw unavailable();
    return { payload: encode(row.payload) };
  }

  async discardOrphans(client: PoolClient, groupId: string): Promise<void> {
    await client.query(
      `DELETE FROM hash_talk.protected_group_tree_blocks b WHERE b.group_id=$1
       AND NOT EXISTS(SELECT 1 FROM hash_talk.protected_group_tree_stage_blocks r
         WHERE r.group_id=b.group_id AND r.hash=b.hash)`,
      [groupId],
    );
  }

  private async block(client: PoolClient, scope: TreeBlockScope) {
    const {
      rows: [row],
    } = await client.query<{ bytes: number; stored: boolean }>(
      `SELECT b.bytes,(b.payload IS NOT NULL) AS stored
       FROM hash_talk.protected_group_tree_stage_blocks r
       JOIN hash_talk.protected_group_tree_blocks b USING(group_id,hash)
       WHERE r.stage=$1 AND r.group_id=$2 AND r.hash=$3`,
      [scope.id, scope.groupId, scope.hash],
    );
    if (!row) throw unavailable();
    return row;
  }
}
