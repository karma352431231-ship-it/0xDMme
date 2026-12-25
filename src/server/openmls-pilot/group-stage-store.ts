import type { Pool, PoolClient } from 'pg';
import { AccountError, encode } from '../../shared/account/index.ts';
import { verifyAttachmentPart } from '../../shared/attachments/index.ts';
import type { AttachmentRef } from '../../shared/attachments/index.ts';
import type { GroupEvent } from '../../shared/groups/index.ts';
import type { GroupMlsScope } from '../../shared/openmls-pilot/group-material.ts';
import type { ArchiveDevice } from '../../shared/openmls-pilot/archive-access.ts';
import {
  groupStageAccounting,
  stageObjectNames,
  stageObjectRef,
  stageTreeRef,
} from '../../shared/openmls-pilot/group-stage.ts';
import type {
  GroupStageProof,
  StageObjectName,
} from '../../shared/openmls-pilot/group-stage.ts';
import type { ContactAuthority, GroupStore } from '../database/index.ts';
import { groupAudience } from './group-material.ts';
import { GroupTreeStore } from './group-tree-store.ts';
import { verifyStoredObject } from './verified-object.ts';
import { GroupMembershipStore } from './group-membership-store.ts';
import { groupPublisherAccess } from './group-publisher.ts';

const unavailable = () =>
  new AccountError(404, 'Experimental group stage unavailable.');
const stale = () =>
  new AccountError(
    409,
    'Experimental group stage authority changed.',
    'stale-send-material',
  );

interface StageRow {
  epoch: number;
  ready: boolean;
  proof: GroupStageProof;
}

type StageScope = GroupMlsScope & { id: string };
type PartScope = StageScope & { name: StageObjectName; index: number };
type TreeBlockScope = StageScope & { hash: string };
type PreviousStage = {
  id: string;
  sequence: string;
  mls: string;
  version: string;
  cut: string;
};

function follows(
  manifest: GroupStageProof['manifest'],
  previous: PreviousStage | undefined,
): boolean {
  if (!previous) return manifest.sequence === 1 && manifest.previous === null;
  if (
    manifest.sequence !== Number(previous.sequence) + 1 ||
    manifest.previous !== previous.id
  )
    return false;
  return followsSession(manifest, previous);
}

function followsSession(
  manifest: GroupStageProof['manifest'],
  previous: PreviousStage,
): boolean {
  if (manifest.version === 3 && manifest.change.host)
    return (
      previous.version === '3' &&
      manifest.mlsId !== previous.mls &&
      manifest.cut !== previous.cut
    );
  return (
    manifest.mlsId === previous.mls &&
    (previous.version !== '3' || manifest.version === 3) &&
    changesCutOrRoster(manifest, previous)
  );
}

function changesCutOrRoster(
  manifest: GroupStageProof['manifest'],
  previous: PreviousStage,
): boolean {
  if (manifest.version !== 3) return true;
  const { additions, removals } = manifest.change;
  return Boolean(
    additions.length || removals.length || manifest.cut !== previous.cut,
  );
}

function stageRef(row: StageRow, part: PartScope): AttachmentRef {
  const ref = stageObjectRef(row.proof.manifest, part.name);
  if (!ref?.parts[part.index]) throw unavailable();
  return ref;
}

/** Owns the opaque partial objects of a group publication until it is accepted. */
export class GroupStageStore {
  private readonly pool: Pick<Pool, 'query'>;
  private readonly groups: Pick<
    GroupStore,
    'withGroupAuthority' | 'assertGroupControlCapacity' | 'writable'
  >;
  private readonly trees = new GroupTreeStore();
  private readonly membership = new GroupMembershipStore();

  constructor(
    pool: Pick<Pool, 'query'>,
    groups: Pick<
      GroupStore,
      'withGroupAuthority' | 'assertGroupControlCapacity' | 'writable'
    >,
  ) {
    this.pool = pool;
    this.groups = groups;
  }

  reserve(
    authority: ContactAuthority,
    input: { id: string; proof: GroupStageProof },
  ) {
    const { id, proof } = input;
    const manifest = proof.manifest;
    return this.groups.withGroupAuthority(
      authority,
      manifest,
      async (client, group) => {
        if (group.kind === 'delete') throw unavailable();
        await this.groups.writable(client, manifest.groupId);
        const { cut } = await groupAudience(client, group, manifest.head);
        if (cut !== manifest.cut) throw stale();
        await this.discardInactive(client, manifest);
        const old = await this.find(client, { ...manifest, id });
        if (old) {
          if (!old.ready) await this.keepPending(client, id);
          return this.progress(client, {
            id,
            proof: old.proof,
            ready: old.ready,
          });
        }
        if (manifest.version === 3)
          await this.membership.validate(client, group, manifest);
        await this.checkChain(client, { id, proof, epoch: group.epoch });
        return this.progress(client, { id, proof, ready: false });
      },
    );
  }

  private async checkChain(
    client: PoolClient,
    input: { id: string; proof: GroupStageProof; epoch: number },
  ) {
    const { id, proof, epoch } = input;
    const manifest = proof.manifest;
    const {
      rows: [previous],
    } = await client.query<PreviousStage>(
      `SELECT id, sequence::text, proof->'manifest'->>'mlsId' AS mls,
         proof->'manifest'->>'version' AS version, proof->'manifest'->>'cut' AS cut
       FROM hash_talk.protected_group_stages WHERE group_id=$1 AND ready ORDER BY protected_group_stages.sequence DESC LIMIT 1`,
      [manifest.groupId],
    );
    if (!follows(manifest, previous)) throw stale();
    await this.insertReservation(client, { id, proof, epoch });
    const tree = stageTreeRef(manifest);
    if (tree)
      await this.trees.reserve(
        client,
        { id, groupId: manifest.groupId },
        tree.blocks,
      );
    await this.groups.assertGroupControlCapacity(client, manifest.groupId);
  }

  private async discardInactive(
    client: PoolClient,
    manifest: GroupStageProof['manifest'],
  ) {
    const discarded = await client.query(
      `DELETE FROM hash_talk.protected_group_stages WHERE group_id=$1 AND NOT ready
       AND (expires_at<=now() OR proof->'manifest'->>'head' <> $2
            OR proof->'manifest'->>'cut' <> $3)`,
      [manifest.groupId, manifest.head, manifest.cut],
    );
    if (discarded.rowCount)
      await this.trees.discardOrphans(client, manifest.groupId);
  }

  private async keepPending(client: PoolClient, id: string) {
    await client.query(
      `UPDATE hash_talk.protected_group_stages SET expires_at=now()+interval '30 minutes'
       WHERE id=$1 AND NOT ready AND expires_at < now()+interval '20 minutes'`,
      [id],
    );
  }

  private async insertReservation(
    client: PoolClient,
    input: { id: string; proof: GroupStageProof; epoch: number },
  ) {
    const { id, proof, epoch } = input;
    const { groupId, sequence } = proof.manifest;
    const { bytes, charge } = groupStageAccounting(proof);
    const inserted = await client.query(
      `INSERT INTO hash_talk.protected_group_stages (id, group_id, sequence, epoch, bytes, charge, proof)
       VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
      [id, groupId, sequence, epoch, bytes, charge, proof],
    );
    if (!inserted.rowCount)
      throw new AccountError(409, 'Group stage is reserved.');
  }

  writeTreeBlock(
    authority: ContactAuthority,
    input: TreeBlockScope,
    bytes: Uint8Array<ArrayBuffer>,
  ) {
    return this.groups.withGroupAuthority(authority, input, async (client) => {
      await this.groups.writable(client, input.groupId);
      const row = await this.writer(client, authority, input);
      const result = await this.trees.write(client, input, bytes);
      if (!row.ready) await this.keepPending(client, input.id);
      return result;
    });
  }

  async write(
    authority: ContactAuthority,
    input: PartScope,
    bytes: Uint8Array<ArrayBuffer>,
  ) {
    return this.groups.withGroupAuthority(authority, input, async (client) => {
      await this.groups.writable(client, input.groupId);
      const row = await this.writer(client, authority, input);
      const ref = stageRef(row, input);
      await verifyAttachmentPart(ref, input.index, bytes);
      if (!row.ready) {
        await client.query(
          `INSERT INTO hash_talk.protected_group_stage_parts (stage,name,position,payload)
           VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
          [input.id, input.name, input.index, Buffer.from(bytes)],
        );
        await this.keepPending(client, input.id);
      }
      return { index: input.index, hash: ref.parts[input.index]!.hash };
    });
  }

  async confirm(authority: ContactAuthority, scope: StageScope) {
    const stage = await this.groups.withGroupAuthority(
      authority,
      scope,
      (client, group) => this.confirmable(client, authority, scope, group),
    );
    if (!stage.ready) await this.verifyObjects(scope.id, stage.proof);
    return this.groups.withGroupAuthority(
      authority,
      scope,
      async (client, group) => {
        const row = await this.confirmable(client, authority, scope, group);
        if (!row.ready) {
          if ((await this.trees.missing(client, scope)).length)
            throw new AccountError(
              409,
              'Experimental group stage has missing tree blocks.',
            );
          const manifest = row.proof.manifest;
          let liveReady = false;
          if (manifest.version === 3) {
            liveReady = await this.membership.accept(
              client,
              group,
              scope.id,
              manifest,
            );
            await this.groups.assertGroupControlCapacity(client, scope.groupId);
          }
          await client.query(
            'UPDATE hash_talk.protected_group_stages SET ready=true,live_ready=$2 WHERE id=$1',
            [scope.id, liveReady],
          );
        }
        return { id: scope.id, ready: true };
      },
    );
  }

  /** The caller has authenticated the current group and its archive audience cut. */
  async requireLive(
    client: PoolClient,
    input: {
      groupId: string;
      cut: string;
      stage: string;
      mlsId: string;
      device: ArchiveDevice;
    },
  ): Promise<void> {
    const {
      rows: [row],
    } = await client.query<{
      id: string;
      live_ready: boolean;
      proof: GroupStageProof;
    }>(
      `SELECT id,live_ready,proof FROM hash_talk.protected_group_stages
       WHERE group_id=$1 AND ready ORDER BY protected_group_stages.sequence DESC LIMIT 1`,
      [input.groupId],
    );
    const manifest = row?.proof.manifest;
    if (
      !row?.live_ready ||
      row.id !== input.stage ||
      manifest?.version !== 3 ||
      manifest.cut !== input.cut ||
      manifest.mlsId !== input.mlsId ||
      !(await this.membership.hasCurrentMember(
        client,
        input.groupId,
        input.device,
      ))
    )
      throw stale();
  }

  private async confirmable(
    client: PoolClient,
    authority: ContactAuthority,
    scope: StageScope,
    group: GroupEvent,
  ) {
    if (group.kind === 'delete') throw unavailable();
    await this.groups.writable(client, scope.groupId);
    const row = await this.writer(client, authority, scope);
    const { cut } = await groupAudience(client, group, scope.head);
    if (row.proof.manifest.cut !== cut) throw stale();
    return row;
  }

  private async verifyObjects(id: string, proof: GroupStageProof) {
    for (const name of stageObjectNames) {
      const ref = stageObjectRef(proof.manifest, name);
      if (ref) await this.verifyObject(id, name, ref);
    }
  }

  /** Parts are immutable. Expensive verification stays outside group locks. */
  private async verifyObject(
    id: string,
    name: StageObjectName,
    ref: AttachmentRef,
  ) {
    await verifyStoredObject(ref, async (position, limit) => {
      const { rows } = await this.pool.query<{
        position: number;
        payload: Buffer;
      }>(
        `SELECT position,payload FROM hash_talk.protected_group_stage_parts
         WHERE stage=$1 AND name=$2 AND position >= $3 ORDER BY position LIMIT $4`,
        [id, name, position, limit],
      );
      return rows;
    });
  }

  manifest(authority: ContactAuthority, scope: StageScope) {
    return this.groups.withGroupAuthority(
      authority,
      scope,
      async (client, group) =>
        (await this.reader(client, authority, scope, group)).proof,
    );
  }

  publisher(authority: ContactAuthority, scope: StageScope) {
    return this.groups.withGroupAuthority(
      authority,
      scope,
      async (client, group) => {
        const {
          proof: { manifest },
        } = await this.reader(client, authority, scope, group);
        return groupPublisherAccess(client, {
          accountId: manifest.publisher,
          deviceId: manifest.device,
        });
      },
    );
  }

  roster(
    authority: ContactAuthority,
    scope: StageScope,
    after: ArchiveDevice | null,
  ) {
    return this.groups.withGroupAuthority(
      authority,
      scope,
      async (client, group) => {
        const row = await this.reader(client, authority, scope, group);
        if (row.proof.manifest.version !== 3) throw unavailable();
        return this.membership.roster(client, {
          groupId: scope.groupId,
          sequence: row.proof.manifest.sequence,
          after,
        });
      },
    );
  }

  async list(
    authority: ContactAuthority,
    scope: GroupMlsScope,
    after: number,
    anchor?: string | null,
  ) {
    const size = 16;
    return this.groups.withGroupAuthority(
      authority,
      scope,
      async (client, group) => {
        const member = group.members.find(
          ({ accountId }) => accountId === authority.session.accountId,
        );
        if (!member || group.kind === 'delete') throw unavailable();
        if (anchor !== undefined && after > 0) {
          const match = await client.query(
            'SELECT 1 FROM hash_talk.protected_group_stages WHERE group_id=$1 AND ready AND epoch>=$2 AND sequence=$3 AND id=$4',
            [scope.groupId, member.joined, after, anchor],
          );
          if (!match.rowCount) return { items: [], next: null, reset: true };
        }
        const { rows } = await client.query<{ id: string; sequence: string }>(
          `SELECT id,sequence::text FROM hash_talk.protected_group_stages
         WHERE group_id=$1 AND ready AND epoch >= $2 AND sequence > $3
         ORDER BY protected_group_stages.sequence LIMIT $4`,
          [scope.groupId, member.joined, after, size + 1],
        );
        const items = rows
          .slice(0, size)
          .map(({ id, sequence }) => ({ id, sequence: Number(sequence) }));
        return {
          items,
          next: rows.length > size ? items.at(-1)!.sequence : null,
        };
      },
    );
  }

  cancel(authority: ContactAuthority, scope: StageScope) {
    return this.groups.withGroupAuthority(authority, scope, async (client) => {
      const row = await this.writer(client, authority, scope);
      if (row.ready)
        throw new AccountError(
          409,
          'A published group stage cannot be cancelled.',
        );
      await client.query(
        'DELETE FROM hash_talk.protected_group_stages WHERE id=$1',
        [scope.id],
      );
      await this.trees.discardOrphans(client, scope.groupId);
      return { status: 'cancelled' };
    });
  }

  readTreeBlock(authority: ContactAuthority, input: TreeBlockScope) {
    return this.groups.withGroupAuthority(
      authority,
      input,
      async (client, group) => {
        await this.reader(client, authority, input, group);
        return this.trees.read(client, input);
      },
    );
  }

  read(authority: ContactAuthority, input: PartScope) {
    return this.groups.withGroupAuthority(
      authority,
      input,
      async (client, group) => {
        const row = await this.reader(client, authority, input, group);
        stageRef(row, input);
        const {
          rows: [part],
        } = await client.query<{ payload: Buffer }>(
          'SELECT payload FROM hash_talk.protected_group_stage_parts WHERE stage=$1 AND name=$2 AND position=$3',
          [input.id, input.name, input.index],
        );
        if (!part) throw unavailable();
        return { payload: encode(part.payload) };
      },
    );
  }

  private async find(client: PoolClient, scope: StageScope) {
    const {
      rows: [row],
    } = await client.query<StageRow>(
      'SELECT epoch,ready,proof FROM hash_talk.protected_group_stages WHERE id=$1 AND group_id=$2',
      [scope.id, scope.groupId],
    );
    return row;
  }

  private async writer(
    client: PoolClient,
    authority: ContactAuthority,
    scope: StageScope,
  ) {
    const row = await this.find(client, scope);
    if (!row) throw unavailable();
    const manifest = row.proof.manifest;
    if (
      manifest.publisher !== authority.session.accountId ||
      manifest.device !== authority.session.deviceId
    )
      throw unavailable();
    if (manifest.head !== scope.head) throw stale();
    return row;
  }

  private async reader(
    client: PoolClient,
    authority: ContactAuthority,
    scope: StageScope,
    group: GroupEvent,
  ) {
    const row = await this.find(client, scope);
    const member = group.members.find(
      ({ accountId }) => accountId === authority.session.accountId,
    );
    if (
      group.kind === 'delete' ||
      !row?.ready ||
      !member ||
      member.joined > row.epoch
    )
      throw unavailable();
    return row;
  }

  private async progress(
    client: PoolClient,
    input: { id: string; proof: GroupStageProof; ready: boolean },
  ) {
    const { id, proof, ready } = input;
    const { rows } = await client.query<{
      name: StageObjectName;
      positions: number[];
    }>(
      `SELECT name,array_agg(position ORDER BY position) AS positions
       FROM hash_talk.protected_group_stage_parts WHERE stage=$1 GROUP BY name`,
      [id],
    );
    return {
      id,
      ready,
      commit: [],
      welcome: [],
      ...(stageTreeRef(proof.manifest) && {
        tree: [],
        missingBlocks: await this.trees.missing(client, {
          id,
          groupId: proof.manifest.groupId,
        }),
      }),
      ...Object.fromEntries(
        rows.map(({ name, positions }) => [name, positions]),
      ),
    };
  }
}
