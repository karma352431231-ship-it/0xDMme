import type { ArchiveAccess } from '../../shared/openmls-pilot/archive-access.ts';
import type { PoolClient } from 'pg';
import { AccountError } from '../../shared/account/index.ts';
import { canonical } from '../../shared/devices/index.ts';
import { groupCanRead, groupEventHash } from '../../shared/groups/index.ts';
import type { GroupEvent } from '../../shared/groups/index.ts';
import {
  groupArchivePageBytes,
  groupArchivePageHash,
  groupArchiveRecipientId,
} from '../../shared/openmls-pilot/group-archive.ts';
import type {
  GroupArchivePage,
  GroupArchiveProof,
} from '../../shared/openmls-pilot/group-archive.ts';
import type { GroupMlsScope } from '../../shared/openmls-pilot/group-material.ts';
import type { ContactAuthority, GroupStore } from '../database/index.ts';
import { groupPublisherAccess } from './group-publisher.ts';
import {
  expectedGroupArchiveGrants,
  groupArchiveGrantCount,
} from './group-archive-material.ts';
import { groupAudience } from './group-material.ts';

type EpochScope = GroupMlsScope & { id: string };
type GroupAuthority = Pick<
  GroupStore,
  'withGroupAuthority' | 'writable' | 'assertGroupControlCapacity'
>;
type EpochRow = { proof: GroupArchiveProof; ready: boolean; epoch: number };

const unavailable = () =>
  new AccountError(404, 'Protected group archive unavailable.');
const stale = () =>
  new AccountError(
    409,
    'Protected group archive authority changed.',
    'stale-send-material',
  );

async function verifyCurrent(
  client: PoolClient,
  event: GroupEvent,
  proof: GroupArchiveProof,
) {
  const scope = proof.manifest.scope;
  const audience = await groupAudience(client, event, scope.head);
  if (
    event.kind === 'delete' ||
    scope.head !== (await groupEventHash(event)) ||
    scope.epoch !== event.epoch ||
    scope.cut !== audience.cut ||
    claimedGrants(proof) !== (await requiredGrants(client, event))
  )
    throw stale();
}

function claimedGrants(proof: GroupArchiveProof): number {
  return proof.manifest.pages.reduce((total, { count }) => total + count, 0);
}

function requiredGrants(client: PoolClient, group: GroupEvent) {
  return groupArchiveGrantCount(
    client,
    group.members.map(({ accountId }) => accountId),
  );
}

/** The accepted archive that holds a key for every device ready now. One
 * accepted before a device became ready stays readable but takes no more. */
async function currentArchive(
  client: PoolClient,
  group: GroupEvent,
  scope: { groupId: string; cut: string },
): Promise<GroupArchiveProof | null> {
  const { rows } = await client.query<{ proof: GroupArchiveProof }>(
    'SELECT proof FROM hash_talk.protected_group_archive_epochs WHERE group_id=$1 AND cut=$2 AND ready',
    [scope.groupId, scope.cut],
  );
  if (!rows.length) return null;
  const required = await requiredGrants(client, group);
  return (
    rows.find(({ proof }) => claimedGrants(proof) === required)?.proof ?? null
  );
}

function epochCharge(proof: GroupArchiveProof): number {
  return (
    new TextEncoder().encode(JSON.stringify(proof)).length +
    proof.manifest.pages.reduce((total, { bytes }) => total + bytes + 512, 512)
  );
}

export class GroupArchiveStore {
  private readonly groups: GroupAuthority;

  constructor(groups: GroupAuthority) {
    this.groups = groups;
  }

  /** History admission calls this under the same group membership transaction. */
  async requireCurrent(
    client: PoolClient,
    group: GroupEvent,
    archiveId: string,
  ) {
    const row = await this.find(client, {
      groupId: group.groupId,
      head: await groupEventHash(group),
      id: archiveId,
    });
    if (!row?.ready) throw unavailable();
    await verifyCurrent(client, group, row.proof);
    return row.proof.manifest.scope;
  }

  reserve(authority: ContactAuthority, proof: GroupArchiveProof) {
    const scope = proof.manifest.scope;
    return this.groups.withGroupAuthority(
      authority,
      scope,
      async (client, group) => {
        await this.groups.writable(client, scope.groupId);
        await verifyCurrent(client, group, proof);
        await client.query(
          `DELETE FROM hash_talk.protected_group_archive_epochs WHERE group_id=$1 AND NOT ready
          AND (cut<>$2 OR expires_at<=now() OR (id<>$3 AND
            proof->'manifest'->'scope'->>'publisher'=$4 AND proof->'manifest'->'scope'->>'device'=$5))`,
          [
            scope.groupId,
            scope.cut,
            scope.id,
            authority.session.accountId,
            authority.session.deviceId,
          ],
        );
        const old = await this.find(client, scope);
        if (old) {
          if (canonical(old.proof) === canonical(proof))
            return this.progress(client, scope.id, old.ready);
          throw stale();
        }
        if (await currentArchive(client, group, scope)) throw stale();
        const inserted = await client.query(
          `INSERT INTO hash_talk.protected_group_archive_epochs (id,group_id,cut,epoch,proof,charge)
         VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
          [
            scope.id,
            scope.groupId,
            scope.cut,
            scope.epoch,
            proof,
            epochCharge(proof),
          ],
        );
        if (!inserted.rowCount) throw stale();
        await this.groups.assertGroupControlCapacity(client, scope.groupId);
        return this.progress(client, scope.id, false);
      },
    );
  }

  current(authority: ContactAuthority, scope: GroupMlsScope & { cut: string }) {
    return this.groups.withGroupAuthority(
      authority,
      scope,
      async (client, group) => {
        const { cut } = await groupAudience(client, group, scope.head);
        if (cut !== scope.cut) throw stale();
        return currentArchive(client, group, scope);
      },
    );
  }

  write(
    authority: ContactAuthority,
    scope: EpochScope,
    page: GroupArchivePage,
  ) {
    return this.groups.withGroupAuthority(
      authority,
      scope,
      async (client, group) => {
        await this.groups.writable(client, scope.groupId);
        const row = await this.writer(client, authority, scope);
        const manifest = row.proof.manifest;
        await verifyCurrent(client, group, row.proof);
        const ref = manifest.pages[page.position];
        if (
          !ref ||
          ref.count !== page.grants.length ||
          ref.bytes !== groupArchivePageBytes(page) ||
          ref.hash !== (await groupArchivePageHash(manifest.scope, page))
        )
          throw new AccountError(400, 'Protected group archive grants differ.');
        if (!row.ready) {
          await client.query(
            `INSERT INTO hash_talk.protected_group_archive_pages (archive,position,body)
           VALUES($1,$2,$3) ON CONFLICT DO NOTHING`,
            [scope.id, page.position, page],
          );
          await client.query(
            `UPDATE hash_talk.protected_group_archive_epochs SET expires_at=now()+interval '30 minutes'
           WHERE id=$1 AND expires_at<now()+interval '20 minutes'`,
            [scope.id],
          );
        }
        return { position: page.position, hash: ref.hash };
      },
    );
  }

  confirm(authority: ContactAuthority, scope: EpochScope) {
    return this.groups.withGroupAuthority(
      authority,
      scope,
      async (client, group) => {
        await this.groups.writable(client, scope.groupId);
        const row = await this.writer(client, authority, scope);
        await verifyCurrent(client, group, row.proof);
        if (!row.ready) {
          if (await currentArchive(client, group, row.proof.manifest.scope))
            throw stale();
          await checkAllGrants(client, { group, scope, proof: row.proof });
          await client.query(
            'UPDATE hash_talk.protected_group_archive_epochs SET ready=true WHERE id=$1',
            [scope.id],
          );
        }
        return { id: scope.id, ready: true };
      },
    );
  }

  read(
    authority: ContactAuthority,
    scope: EpochScope,
    deviceId: string | null,
  ) {
    return this.groups.withGroupAuthority(
      authority,
      scope,
      async (client, group) => {
        const account = authority.session.accountId;
        const row = await this.find(client, scope);
        if (
          (deviceId !== null && deviceId !== authority.session.deviceId) ||
          !row?.ready ||
          !groupCanRead(group, account, row.epoch)
        )
          throw unavailable();
        const recipient = { accountId: account, deviceId };
        const {
          rows: [page],
        } = await client.query<{ body: GroupArchivePage }>(
          `SELECT body FROM hash_talk.protected_group_archive_pages
         WHERE archive=$1 AND body->'grants' @> jsonb_build_array($2::jsonb) LIMIT 1`,
          [scope.id, JSON.stringify(recipient)],
        );
        const { publisher, device } = row.proof.manifest.scope;
        if (!page && deviceId !== null) {
          const linked = await client.query<{
            grant: unknown;
            source: ArchiveAccess;
          }>(
            `SELECT l.record AS "grant",a.record AS source FROM hash_talk.protected_group_link_grants l JOIN hash_talk.protected_archive_access a ON a.account_id=l.account_id AND a.device_id=(l.record->'body'->>'sourceDevice')::uuid WHERE l.archive=$1 AND l.account_id=$2 AND l.device_id=$3`,
            [scope.id, account, deviceId],
          );
          if (linked.rows[0])
            return {
              proof: row.proof,
              linkedGrant: linked.rows[0].grant,
              linkSource: linked.rows[0].source,
              publisherAccess: await groupPublisherAccess(client, {
                accountId: publisher,
                deviceId: device,
              }),
            };
        }
        if (!page) throw unavailable();
        return {
          proof: row.proof,
          page: page.body,
          publisherAccess: await groupPublisherAccess(client, {
            accountId: publisher,
            deviceId: device,
          }),
        };
      },
    );
  }

  cancel(authority: ContactAuthority, scope: EpochScope) {
    return this.groups.withGroupAuthority(authority, scope, async (client) => {
      const row = await this.writer(client, authority, scope);
      if (row.ready) throw stale();
      await client.query(
        'DELETE FROM hash_talk.protected_group_archive_epochs WHERE id=$1',
        [scope.id],
      );
      return { status: 'cancelled' };
    });
  }

  private async find(client: PoolClient, scope: EpochScope) {
    const {
      rows: [row],
    } = await client.query<EpochRow>(
      'SELECT proof,ready,epoch FROM hash_talk.protected_group_archive_epochs WHERE id=$1 AND group_id=$2',
      [scope.id, scope.groupId],
    );
    return row;
  }

  private async writer(
    client: PoolClient,
    authority: ContactAuthority,
    scope: EpochScope,
  ) {
    const row = await this.find(client, scope);
    if (
      !row ||
      row.proof.manifest.scope.publisher !== authority.session.accountId ||
      row.proof.manifest.scope.device !== authority.session.deviceId
    )
      throw unavailable();
    if (row.proof.manifest.scope.head !== scope.head) throw stale();
    return row;
  }

  private async progress(client: PoolClient, id: string, ready: boolean) {
    const { rows } = await client.query<{ position: number }>(
      'SELECT position FROM hash_talk.protected_group_archive_pages WHERE archive=$1 ORDER BY position',
      [id],
    );
    return { id, ready, pages: rows.map(({ position }) => position) };
  }
}

async function checkAllGrants(
  client: PoolClient,
  input: {
    group: GroupEvent;
    scope: EpochScope;
    proof: GroupArchiveProof;
  },
) {
  const { group, scope, proof } = input;
  const expected = await expectedGroupArchiveGrants(
    client,
    group.members.map(({ accountId }) => accountId),
  );
  const { rows } = await client.query<{
    position: number;
    accountId: string;
    deviceId: string | null;
    keyHash: string;
  }>(
    `SELECT p.position,entry->>'accountId' AS "accountId",entry->>'deviceId' AS "deviceId",entry->>'keyHash' AS "keyHash"
     FROM hash_talk.protected_group_archive_pages p CROSS JOIN LATERAL jsonb_array_elements(p.body->'grants') WITH ORDINALITY AS entries(entry,ordinal)
     WHERE p.archive=$1 ORDER BY p.position,ordinal`,
    [scope.id],
  );
  const claimed = claimedGrants(proof);
  if (rows.length !== claimed || expected.size !== claimed) throw stale();
  let previous = '';
  for (const row of rows) {
    const id = groupArchiveRecipientId(row);
    if (id <= previous || expected.get(id) !== row.keyHash) throw stale();
    previous = id;
  }
}
