import type { PoolClient } from 'pg';
import { AccountError, keys, uuid } from '../../shared/account/index.ts';
import type { AccountSession } from '../../shared/account/index.ts';
import { fingerprint } from '../../shared/devices/index.ts';
import type { GroupEvent } from '../../shared/groups/index.ts';
import type { ArchiveAccess } from '../../shared/openmls-pilot/archive-access.ts';
import {
  groupAudienceCut,
  groupDeviceCursor,
  groupPilotMaterialPageSize,
} from '../../shared/openmls-pilot/group-material.ts';
import type {
  GroupDeviceCursor,
  GroupDirectory,
} from '../../shared/openmls-pilot/group-material.ts';
import type { GroupStore } from '../database/index.ts';
import { availableLivePackages } from './live-package-store.ts';
import { GroupMembershipStore } from './group-membership-store.ts';
import { requireProtectedRecipients } from './protected-accounts.ts';
import type { ProtectedAccounts } from './protected-accounts.ts';

const stale = () =>
  new AccountError(
    409,
    'Experimental group devices changed.',
    'stale-send-material',
  );

type GroupAuthority = Pick<GroupStore, 'withGroupAuthority'>;

async function readDirectories(
  client: PoolClient,
  state: GroupEvent,
): Promise<GroupDirectory[]> {
  const { rows } = await client.query<GroupDirectory>(
    `SELECT account_id AS "accountId", head FROM hash_talk.device_directories
     WHERE account_id = ANY($1::uuid[]) ORDER BY account_id`,
    [state.members.map(({ accountId }) => accountId)],
  );
  if (rows.length !== state.members.length)
    throw new AccountError(
      409,
      'An experimental group directory is unavailable.',
    );
  return rows;
}

export async function groupAudience(
  client: PoolClient,
  state: GroupEvent,
  head: string,
) {
  const directories = await readDirectories(client, state);
  const cut = await groupAudienceCut(
    { groupId: state.groupId, head },
    state,
    directories,
  );
  return { directories, cut };
}

async function accessPage(
  client: PoolClient,
  accounts: string[],
  after: GroupDeviceCursor | null,
  excludeGroup: string | null,
) {
  const pageSize = groupPilotMaterialPageSize;
  const { rows } = await client.query<{ record: ArchiveAccess }>(
    `SELECT a.record FROM hash_talk.protected_archive_access a
     JOIN hash_talk.device_directories d ON d.account_id = a.account_id
     WHERE a.account_id = ANY($1::uuid[])
       AND d.event->'devices' @> jsonb_build_array(jsonb_build_object('id', a.device_id::text))
       AND ($2::uuid IS NULL OR (a.account_id, a.device_id) > ($2, $3::uuid))
       AND ($5::uuid IS NULL OR NOT EXISTS (
         SELECT 1 FROM hash_talk.protected_group_mls_members m
         WHERE m.group_id=$5 AND (m.account_id,m.device_id)=(a.account_id,a.device_id)
           AND m.removed_sequence IS NULL
       ))
     ORDER BY a.account_id, a.device_id LIMIT $4`,
    [
      accounts,
      after?.accountId ?? null,
      after?.deviceId ?? null,
      pageSize + 1,
      excludeGroup,
    ],
  );
  const access = rows.slice(0, pageSize).map(({ record }) => record);
  const final = access.at(-1)?.body;
  const next =
    rows.length > pageSize && final
      ? { accountId: final.accountId, deviceId: final.deviceId }
      : null;
  return { access, next };
}

export function createGroupMaterial(
  groups: GroupAuthority,
  accounts: ProtectedAccounts,
) {
  const membership = new GroupMembershipStore();
  return async (session: AccountSession, data: Record<string, unknown>) => {
    const excludeAdmitted = data['excludeAdmitted'] === true;
    keys(data, [
      'operation',
      'directory',
      'groupId',
      'head',
      'cut',
      'after',
      ...(excludeAdmitted ? ['excludeAdmitted'] : []),
    ]);
    const authority = { session, directory: fingerprint(data['directory']) };
    const scope = {
      groupId: uuid(data['groupId']),
      head: fingerprint(data['head']),
    };
    const expected = data['cut'] === null ? null : fingerprint(data['cut']);
    const after = groupDeviceCursor(data['after']);
    if (!expected && after)
      throw new AccountError(
        400,
        'Continuation requires a group audience cut.',
      );
    return groups.withGroupAuthority(
      authority,
      scope,
      async (client, state) => {
        requireProtectedRecipients(
          accounts,
          state.members.map(({ accountId }) => accountId),
        );
        const audience = await groupAudience(client, state, scope.head);
        if (expected && expected !== audience.cut) throw stale();
        const heads = new Map(
          audience.directories.map(({ accountId, head }) => [accountId, head]),
        );
        const { access, next } = await accessPage(
          client,
          [...heads.keys()],
          after,
          excludeAdmitted ? scope.groupId : null,
        );
        const packages = await availableLivePackages(client, { access, heads });
        return {
          ...audience,
          packages,
          next,
          ...(excludeAdmitted && !after
            ? { session: await membership.sessionStatus(client, state) }
            : {}),
        };
      },
    );
  };
}
