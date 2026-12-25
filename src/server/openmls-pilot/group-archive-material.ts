import {
  accountRecoveryRows,
  readyArchiveMaterial,
} from './archive-material.ts';
import type { PoolClient } from 'pg';
import { createHash } from 'node:crypto';
import { AccountError, keys, uuid } from '../../shared/account/index.ts';
import type { AccountSession } from '../../shared/account/index.ts';
import { fingerprint } from '../../shared/devices/index.ts';
import {
  groupArchiveMaterialPageSize,
  groupArchiveRecipientId,
} from '../../shared/openmls-pilot/group-archive.ts';
import type { GroupStore } from '../database/index.ts';
import { groupAudience } from './group-material.ts';

const accountPageSize = groupArchiveMaterialPageSize;
const unavailable = () =>
  new AccountError(
    409,
    'Protected group archive access is incomplete.',
    'stale-send-material',
  );

export function createGroupArchiveMaterial(
  groups: Pick<GroupStore, 'withGroupAuthority'>,
) {
  return async (session: AccountSession, data: Record<string, unknown>) => {
    keys(data, ['operation', 'directory', 'groupId', 'head', 'cut', 'after']);
    const authority = { session, directory: fingerprint(data['directory']) };
    const scope = {
      groupId: uuid(data['groupId']),
      head: fingerprint(data['head']),
    };
    const expected = data['cut'] === null ? null : fingerprint(data['cut']);
    const after = data['after'] === null ? null : uuid(data['after']);
    if (after && !expected) throw unavailable();
    return groups.withGroupAuthority(
      authority,
      scope,
      async (client, group) => {
        const audience = await groupAudience(client, group, scope.head);
        if (expected !== null && audience.cut !== expected) throw unavailable();
        const accounts = audience.directories.map(({ accountId }) => accountId);
        const page = accounts
          .filter((account) => after === null || account > after)
          .slice(0, accountPageSize + 1);
        const material = await readyArchiveMaterial(
          client,
          page.slice(0, accountPageSize),
        );
        return {
          ...audience,
          accounts: material,
          next:
            page.length > accountPageSize ? page[accountPageSize - 1] : null,
        };
      },
    );
  };
}

function keyHash(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

/** The current group authority lock covers every membership and directory used
 * here. One member's device that cannot receive keys yet must not stop the
 * group: it is left out until it is ready, and reads through the account key. */
export async function expectedGroupArchiveGrants(
  client: PoolClient,
  accounts: string[],
) {
  const roots = await accountRecoveryRows(client, accounts);
  const { rows } = await client.query<{
    accountId: string;
    deviceId: string;
    archiveKey: string;
  }>(
    `SELECT d.account_id AS "accountId",device->>'id' AS "deviceId",a.record->'body'->>'archiveKey' AS "archiveKey"
     FROM hash_talk.device_directories d CROSS JOIN LATERAL jsonb_array_elements(d.event->'devices') AS entries(device)
     JOIN hash_talk.protected_archive_access a
       ON a.account_id=d.account_id AND a.device_id=(device->>'id')::uuid
     WHERE d.account_id=ANY($1::uuid[])`,
    [accounts],
  );
  const grants = new Map(
    roots.map(({ accountId, archiveKey }) => [
      groupArchiveRecipientId({ accountId, deviceId: null }),
      keyHash(archiveKey),
    ]),
  );
  for (const { accountId, deviceId, archiveKey } of rows) {
    grants.set(
      groupArchiveRecipientId({ accountId, deviceId }),
      keyHash(archiveKey),
    );
  }
  return grants;
}

/** How many keys a complete archive holds now. Within one membership and
 * directory cut devices only become ready, so an equal count is the same set. */
export async function groupArchiveGrantCount(
  client: PoolClient,
  accounts: string[],
): Promise<number> {
  const {
    rows: [row],
  } = await client.query<{ devices: number }>(
    `SELECT count(*)::integer AS devices
     FROM hash_talk.device_directories d CROSS JOIN LATERAL jsonb_array_elements(d.event->'devices') AS entries(device)
     JOIN hash_talk.protected_archive_access a
       ON a.account_id=d.account_id AND a.device_id=(device->>'id')::uuid
     WHERE d.account_id=ANY($1::uuid[])`,
    [accounts],
  );
  return accounts.length + (row?.devices ?? 0);
}
