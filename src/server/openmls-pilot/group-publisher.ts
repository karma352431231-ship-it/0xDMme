import type { PoolClient } from 'pg';
import { AccountError } from '../../shared/account/index.ts';
import type {
  ArchiveAccess,
  ArchiveDevice,
} from '../../shared/openmls-pilot/archive-access.ts';

/** Call after authorizing the accepted group object and its member epoch. */
export async function groupPublisherAccess(
  client: PoolClient,
  device: ArchiveDevice,
): Promise<ArchiveAccess> {
  const { rows } = await client.query<{ record: ArchiveAccess }>(
    'SELECT record FROM hash_talk.protected_archive_access WHERE account_id=$1 AND device_id=$2',
    [device.accountId, device.deviceId],
  );
  if (!rows[0])
    throw new AccountError(
      404,
      'Protected group publisher authority unavailable.',
    );
  return rows[0].record;
}
