import type pg from 'pg';
import type { GroupStore } from './groups.ts';

/** Protected group uploads that nobody finished. A group that keeps writing
 * replaces its own drafts; this collects the ones left behind when it stops. */
export class ProtectedGroupDraftStore {
  private readonly pool: Pick<pg.Pool, 'query'>;
  private readonly groups: Pick<GroupStore, 'withMaintenance'>;

  constructor(
    pool: Pick<pg.Pool, 'query'>,
    groups: Pick<GroupStore, 'withMaintenance'>,
  ) {
    this.pool = pool;
    this.groups = groups;
  }

  /** Each tick touches at most four groups and a few drafts of each one, under
   * the same group lock that their writers take. */
  async tick(): Promise<void> {
    const { rows } = await this.pool.query<{ id: string }>(
      `SELECT DISTINCT group_id AS id FROM (
         (SELECT group_id FROM hash_talk.protected_group_stages WHERE NOT ready AND expires_at<=now() ORDER BY expires_at LIMIT 4)
         UNION ALL (SELECT group_id FROM hash_talk.protected_group_archive_epochs WHERE NOT ready AND expires_at<=now() ORDER BY expires_at LIMIT 4)
         UNION ALL (SELECT group_id FROM hash_talk.protected_group_history_copies WHERE NOT ready AND expires_at<=now() ORDER BY expires_at LIMIT 4)
       ) expired LIMIT 4`,
    );
    for (const { id } of rows)
      await this.groups.withMaintenance(id, (client) =>
        discardExpired(client, id),
      );
  }

  async nextCollection(): Promise<number | null> {
    const { rows } = await this.pool.query<{ at: Date | null }>(
      `SELECT least(
         (SELECT min(expires_at) FROM hash_talk.protected_group_stages WHERE NOT ready),
         (SELECT min(expires_at) FROM hash_talk.protected_group_archive_epochs WHERE NOT ready),
         (SELECT min(expires_at) FROM hash_talk.protected_group_history_copies WHERE NOT ready)
       ) AS at`,
    );
    return rows[0]?.at?.getTime() ?? null;
  }
}

async function discardExpired(
  client: pg.PoolClient,
  groupId: string,
): Promise<void> {
  await client.query(
    `DELETE FROM hash_talk.protected_group_history_copies WHERE id IN (
       SELECT id FROM hash_talk.protected_group_history_copies
       WHERE group_id=$1 AND NOT ready AND expires_at<=now() ORDER BY expires_at LIMIT 8)`,
    [groupId],
  );
  await client.query(
    `DELETE FROM hash_talk.protected_group_archive_epochs WHERE id IN (
       SELECT id FROM hash_talk.protected_group_archive_epochs
       WHERE group_id=$1 AND NOT ready AND expires_at<=now() ORDER BY expires_at LIMIT 8)`,
    [groupId],
  );
  const stages = await client.query(
    `DELETE FROM hash_talk.protected_group_stages WHERE id IN (
       SELECT id FROM hash_talk.protected_group_stages
       WHERE group_id=$1 AND NOT ready AND expires_at<=now() ORDER BY expires_at LIMIT 4)`,
    [groupId],
  );
  // Blocks are shared between stages: only those without any stage left go.
  if (stages.rowCount)
    await client.query(
      `DELETE FROM hash_talk.protected_group_tree_blocks b WHERE b.group_id=$1
       AND NOT EXISTS(SELECT 1 FROM hash_talk.protected_group_tree_stage_blocks r
         WHERE r.group_id=b.group_id AND r.hash=b.hash)`,
      [groupId],
    );
}
