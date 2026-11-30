import type pg from 'pg';

/** One upload/recovery owner per database. Keep the lease on a dedicated session. */
export async function claimCommunityMediaOwner(
  pool: Pick<pg.Pool, 'connect'>,
  lost: () => void,
): Promise<() => void> {
  const client = await pool.connect();
  client.on('error', lost);
  client.on('end', lost);
  const release = () => {
    client.off('error', lost);
    client.off('end', lost);
    // Destroy the session so the advisory lock cannot survive in an idle pool.
    client.release(true);
  };
  try {
    const result = await client.query<{ held: boolean }>(
      'SELECT pg_try_advisory_lock(1530527044, 1) AS held',
    );
    if (result.rows[0]?.held !== true)
      throw new Error('Community media already has a recovery owner.');
    return release;
  } catch (error: unknown) {
    release();
    throw error;
  }
}
