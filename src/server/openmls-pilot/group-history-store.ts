import type { Pool, PoolClient } from 'pg';
import { AccountError, encode } from '../../shared/account/index.ts';
import { verifyAttachmentPart } from '../../shared/attachments/index.ts';
import { canonical, digest } from '../../shared/devices/index.ts';
import { groupCanRead, groupEventHash } from '../../shared/groups/index.ts';
import type { GroupEvent } from '../../shared/groups/index.ts';
import {
  groupHistoryHasLive,
  groupHistoryHeader,
} from '../../shared/openmls-pilot/group-archive-message.ts';
import type { GroupHistoryCopyProof } from '../../shared/openmls-pilot/group-archive-message.ts';
import type { GroupMlsScope } from '../../shared/openmls-pilot/group-material.ts';
import type {
  ContactAuthority,
  GroupStore,
  GroupMessageStore,
} from '../database/index.ts';
import type { GroupArchiveStore } from './group-archive-store.ts';
import type { GroupStageStore } from './group-stage-store.ts';
import { verifyStoredObject } from './verified-object.ts';
import { groupPublisherAccess } from './group-publisher.ts';
import { expectedGroupArchiveGrants } from './group-archive-material.ts';

type CopyScope = GroupMlsScope & { id: string };
type CopyPart = CopyScope & { position: number };
type GroupAuthority = Pick<
  GroupStore,
  'withGroupAuthority' | 'writable' | 'assertGroupControlCapacity'
>;
type CopyRow = {
  epoch: number;
  ready: boolean;
  proof: GroupHistoryCopyProof | null;
  proof_hash: string | null;
  publisher_device: string | null;
  sender: string;
};
type ReadableCopy = Omit<CopyRow, 'proof'> & { proof: GroupHistoryCopyProof };

const unavailable = () =>
  new AccountError(404, 'Protected group history unavailable.');
const stale = () =>
  new AccountError(
    409,
    'Protected group history changed.',
    'stale-send-material',
  );

function writerMatches(row: CopyRow, authority: ContactAuthority): boolean {
  return (
    row.sender === authority.session.accountId &&
    row.publisher_device === authority.session.deviceId
  );
}

async function matchesTombstone(
  row: CopyRow,
  authority: ContactAuthority,
  proof: GroupHistoryCopyProof,
): Promise<boolean> {
  return (
    row.ready &&
    writerMatches(row, authority) &&
    row.proof_hash === (await digest(canonical(proof.manifest)))
  );
}

function copyCharge(proof: GroupHistoryCopyProof): number {
  const ref = proof.manifest.ciphertext;
  return (
    ref.bytes +
    new TextEncoder().encode(JSON.stringify(proof)).length +
    512 * (1 + ref.parts.length)
  );
}

export class GroupHistoryStore {
  private readonly pool: Pick<Pool, 'query'>;
  private readonly groups: GroupAuthority;
  private readonly archive: Pick<GroupArchiveStore, 'requireCurrent'>;
  private readonly stages: Pick<GroupStageStore, 'requireLive'>;
  private readonly index:
    Pick<GroupMessageStore, 'admitProtectedIndex'> | undefined;

  constructor(input: {
    pool: Pick<Pool, 'query'>;
    groups: GroupAuthority;
    archive: Pick<GroupArchiveStore, 'requireCurrent'>;
    stages: Pick<GroupStageStore, 'requireLive'>;
    index?: Pick<GroupMessageStore, 'admitProtectedIndex'>;
  }) {
    this.pool = input.pool;
    this.groups = input.groups;
    this.archive = input.archive;
    this.stages = input.stages;
    this.index = input.index;
  }

  reserve(
    authority: ContactAuthority,
    scope: CopyScope,
    proof: GroupHistoryCopyProof,
  ) {
    return this.groups.withGroupAuthority(
      authority,
      scope,
      async (client, group) => {
        await this.groups.writable(client, scope.groupId);
        if (groupHistoryHeader(proof.manifest) && !this.index)
          throw unavailable();
        const old = await this.find(client, scope);
        if (old) {
          if (!old.proof) {
            if (await matchesTombstone(old, authority, proof))
              return this.progress(client, scope.id, true);
            throw stale();
          }
          if (canonical(old.proof) !== canonical(proof)) throw stale();
          if (old.ready) return this.progress(client, scope.id, true);
        }
        const epoch = await this.checkCurrent(client, group, proof);
        if (!old)
          await this.reserveBytes(client, { scope, proof, epoch: epoch.epoch });
        return this.progress(client, scope.id, false);
      },
    );
  }

  private async checkCurrent(
    client: PoolClient,
    group: GroupEvent,
    proof: GroupHistoryCopyProof,
  ) {
    const manifest = proof.manifest;
    const scope = manifest.scope;
    const epoch = await this.archive.requireCurrent(
      client,
      group,
      scope.archiveId,
    );
    if (groupHistoryHasLive(manifest))
      await this.stages.requireLive(client, {
        groupId: scope.groupId,
        cut: epoch.cut,
        stage: manifest.live.stage,
        mlsId: manifest.live.mlsId,
        device: { accountId: scope.sender, deviceId: scope.device },
      });
    return epoch;
  }

  private async reserveBytes(
    client: PoolClient,
    input: { scope: CopyScope; proof: GroupHistoryCopyProof; epoch: number },
  ) {
    const { scope, proof, epoch } = input;
    const archive = proof.manifest.scope.archiveId;
    await client.query(
      `DELETE FROM hash_talk.protected_group_history_copies WHERE id IN (
       SELECT id FROM hash_talk.protected_group_history_copies WHERE group_id=$1 AND NOT ready
       AND (archive_id<>$2 OR expires_at<=now()) ORDER BY expires_at LIMIT 8)`,
      [scope.groupId, archive],
    );
    const inserted = await client.query(
      `INSERT INTO hash_talk.protected_group_history_copies (id,group_id,archive_id,epoch,sender,proof,charge,live_hash,proof_hash,publisher_device)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING`,
      [
        scope.id,
        scope.groupId,
        archive,
        epoch,
        proof.manifest.scope.sender,
        proof,
        copyCharge(proof),
        groupHistoryHasLive(proof.manifest)
          ? await digest(proof.manifest.live.packet)
          : null,
        await digest(canonical(proof.manifest)),
        proof.manifest.scope.device,
      ],
    );
    if (!inserted.rowCount) throw stale();
    await this.groups.assertGroupControlCapacity(client, scope.groupId);
  }

  put(
    authority: ContactAuthority,
    scope: CopyPart,
    bytes: Uint8Array<ArrayBuffer>,
  ) {
    return this.groups.withGroupAuthority(
      authority,
      scope,
      async (client, group) => {
        await this.groups.writable(client, scope.groupId);
        const row = await this.writer(client, authority, scope);
        const ref = row.proof.manifest.ciphertext;
        await verifyAttachmentPart(ref, scope.position, bytes);
        if (!row.ready) {
          await this.checkCurrent(client, group, row.proof);
          await client.query(
            'INSERT INTO hash_talk.protected_group_history_parts(copy,position,payload) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
            [scope.id, scope.position, Buffer.from(bytes)],
          );
          await client.query(
            `UPDATE hash_talk.protected_group_history_copies SET expires_at=now()+interval '30 minutes'
           WHERE id=$1 AND expires_at<now()+interval '20 minutes'`,
            [scope.id],
          );
        }
        return {
          position: scope.position,
          hash: ref.parts[scope.position]!.hash,
        };
      },
    );
  }

  async confirm(authority: ContactAuthority, scope: CopyScope) {
    const initial = await this.groups.withGroupAuthority(
      authority,
      scope,
      (client, group) => this.confirmable(client, authority, scope, group),
    );
    if (!initial.proof) return { id: scope.id, ready: true };
    if (!initial.ready) await this.verifyCopy(scope.id, initial.proof);
    const initialProof = initial.proof;
    return this.groups.withGroupAuthority(
      authority,
      scope,
      async (client, group) => {
        const row = await this.confirmable(client, authority, scope, group);
        if (!row.proof) {
          if (!(await matchesTombstone(row, authority, initialProof)))
            throw stale();
          return { id: scope.id, ready: true };
        }
        if (canonical(initialProof) !== canonical(row.proof)) throw stale();
        if (!row.ready) await this.acceptCopy(client, group, row.proof);
        return { id: scope.id, ready: true };
      },
    );
  }

  private async acceptCopy(
    client: PoolClient,
    group: GroupEvent,
    proof: GroupHistoryCopyProof,
  ) {
    const { manifest } = proof;
    const { scope } = manifest;
    const {
      rows: [row],
    } = await client.query<{ sequence: string }>(
      "UPDATE hash_talk.protected_group_history_copies SET ready=true,sequence=nextval('hash_talk.protected_group_history_copy_sequence') WHERE id=$1 RETURNING sequence::text",
      [scope.id],
    );
    const header = groupHistoryHeader(manifest);
    if (!header) return;
    if (!row || !this.index) throw unavailable();
    const hash = await digest(canonical(manifest));
    await this.index.admitProtectedIndex(client, {
      packet: {
        version: 2,
        id: scope.id,
        groupId: scope.groupId,
        archiveId: scope.archiveId,
        head: await groupEventHash(group),
        epoch: group.epoch,
        sender: scope.sender,
        deviceId: scope.device,
        proofHash: hash,
        protectedSequence: Number(row.sequence),
        ...header,
      },
      hash,
      state: group,
      ...(header.viewOnce
        ? {
            onceAudience: {
              cut: (
                await this.archive.requireCurrent(
                  client,
                  group,
                  scope.archiveId,
                )
              ).cut,
              grants: await expectedGroupArchiveGrants(
                client,
                group.members
                  .filter(({ accountId }) => accountId !== scope.sender)
                  .map(({ accountId }) => accountId),
              ),
            },
          }
        : {}),
    });
  }

  private async confirmable(
    client: PoolClient,
    authority: ContactAuthority,
    scope: CopyScope,
    group: GroupEvent,
  ) {
    await this.groups.writable(client, scope.groupId);
    const existing = await this.find(client, scope);
    if (
      existing?.ready &&
      !existing.proof &&
      writerMatches(existing, authority)
    )
      return existing;
    const row = await this.writer(client, authority, scope);
    if (!row.ready) await this.checkCurrent(client, group, row.proof);
    return row;
  }

  private async verifyCopy(id: string, proof: GroupHistoryCopyProof) {
    await verifyStoredObject(
      proof.manifest.ciphertext,
      async (position, limit) => {
        const { rows } = await this.pool.query<{
          position: number;
          payload: Buffer;
        }>(
          'SELECT position,payload FROM hash_talk.protected_group_history_parts WHERE copy=$1 AND position>=$2 ORDER BY position LIMIT $3',
          [id, position, limit],
        );
        return rows;
      },
    );
  }

  manifest(authority: ContactAuthority, scope: CopyScope) {
    return this.groups.withGroupAuthority(
      authority,
      scope,
      async (client, group) =>
        (await this.reader(client, authority, scope, group)).proof,
    );
  }

  publisher(authority: ContactAuthority, scope: CopyScope) {
    return this.groups.withGroupAuthority(
      authority,
      scope,
      async (client, group) => {
        const {
          proof: { manifest },
        } = await this.reader(client, authority, scope, group);
        return groupPublisherAccess(client, {
          accountId: manifest.scope.sender,
          deviceId: manifest.scope.device,
        });
      },
    );
  }

  cancel(authority: ContactAuthority, scope: CopyScope) {
    return this.groups.withGroupAuthority(authority, scope, async (client) => {
      const row = await this.writer(client, authority, scope);
      if (row.ready) throw stale();
      await client.query(
        'DELETE FROM hash_talk.protected_group_history_copies WHERE id=$1',
        [scope.id],
      );
      return { status: 'cancelled' };
    });
  }

  read(authority: ContactAuthority, scope: CopyPart) {
    return this.groups.withGroupAuthority(
      authority,
      scope,
      async (client, group) => {
        const row = await this.reader(client, authority, scope, group);
        if (!row.proof.manifest.ciphertext.parts[scope.position])
          throw unavailable();
        const {
          rows: [part],
        } = await client.query<{ payload: Buffer }>(
          'SELECT payload FROM hash_talk.protected_group_history_parts WHERE copy=$1 AND position=$2',
          [scope.id, scope.position],
        );
        if (!part) throw unavailable();
        return { payload: encode(part.payload) };
      },
    );
  }

  list(
    authority: ContactAuthority,
    scope: GroupMlsScope,
    before: number | null,
  ) {
    return this.groups.withGroupAuthority(
      authority,
      scope,
      async (client, group) => {
        const member = group.members.find(
          ({ accountId }) => accountId === authority.session.accountId,
        );
        if (!member || group.kind === 'delete') throw unavailable();
        const { rows } = await client.query<{
          id: string;
          sequence: string;
          sender: string;
          removed: boolean;
        }>(
          `SELECT id,sequence::text,sender,(deleted_at IS NOT NULL) AS removed FROM hash_talk.protected_group_history_copies
         WHERE group_id=$1 AND ready AND epoch BETWEEN $2 AND $3 AND ($4::bigint IS NULL OR sequence<$4)
         ORDER BY protected_group_history_copies.sequence DESC LIMIT 17`,
          [scope.groupId, member.joined, group.epoch, before],
        );
        const items = rows
          .slice(0, 16)
          .map(({ id, sequence, sender, removed }) => ({
            id,
            sequence: Number(sequence),
            sender,
            removed,
          }));
        return {
          items,
          next: rows.length > 16 ? items.at(-1)!.sequence : null,
        };
      },
    );
  }

  private async find(client: PoolClient, scope: CopyScope) {
    const {
      rows: [row],
    } = await client.query<CopyRow>(
      'SELECT epoch,ready,proof,proof_hash,publisher_device,sender FROM hash_talk.protected_group_history_copies WHERE group_id=$1 AND id=$2',
      [scope.groupId, scope.id],
    );
    return row;
  }

  private async writer(
    client: PoolClient,
    authority: ContactAuthority,
    scope: CopyScope,
  ): Promise<ReadableCopy> {
    const row = await this.find(client, scope);
    if (
      !row?.proof ||
      row.proof.manifest.scope.sender !== authority.session.accountId ||
      row.proof.manifest.scope.device !== authority.session.deviceId
    )
      throw unavailable();
    return { ...row, proof: row.proof };
  }

  private async reader(
    client: PoolClient,
    authority: ContactAuthority,
    scope: CopyScope,
    group: GroupEvent,
  ): Promise<ReadableCopy> {
    const row = await this.find(client, scope);
    if (
      !row?.ready ||
      !row.proof ||
      !groupCanRead(group, authority.session.accountId, row.epoch)
    )
      throw unavailable();
    return { ...row, proof: row.proof };
  }

  private async progress(client: PoolClient, id: string, ready: boolean) {
    const { rows } = await client.query<{ position: number }>(
      'SELECT position FROM hash_talk.protected_group_history_parts WHERE copy=$1 ORDER BY position',
      [id],
    );
    return { id, ready, parts: rows.map(({ position }) => position) };
  }
}
