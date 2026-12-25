import { base64, keys, object, uuid } from '../../shared/account/index.ts';
import { fingerprint } from '../../shared/devices/index.ts';
import { archiveDeviceId } from '../../shared/openmls-pilot/archive-access.ts';
import type { ArchiveDevice } from '../../shared/openmls-pilot/archive-access.ts';
import {
  groupHistoryCopyProof,
  groupHistoryHasLive,
} from '../../shared/openmls-pilot/group-archive-message.ts';
import type { GroupHistoryCopyProof } from '../../shared/openmls-pilot/group-archive-message.ts';
import {
  groupMlsMember,
  groupMlsMemberLimit,
  groupMlsRosterHash,
} from '../../shared/openmls-pilot/group-membership.ts';
import type { GroupMlsMember } from '../../shared/openmls-pilot/group-membership.ts';
import {
  groupStageId,
  groupStageManifest,
  groupStageProof,
} from '../../shared/openmls-pilot/group-stage.ts';
import type { GroupStageManifest } from '../../shared/openmls-pilot/group-stage.ts';
import type { GroupTreeBlockRef } from '../../shared/openmls-pilot/group-tree.ts';
import {
  encodedBytes,
  pilotPublicKeyBytes,
} from '../../shared/openmls-pilot/index.ts';
import { integer } from '../../shared/vault/index.ts';
import type {
  Bytes,
  OpenMlsBindings,
  OpenMlsConversationRoster,
  OpenMlsDevice,
} from './bindings.ts';
import {
  commitChunkedDeviceCheckpoint,
  readChunkedDeviceCheckpoint,
} from './device-secret-store.ts';
import type { GroupStageObjects, PreparedGroupStage } from './group-stage.ts';
import { memberIdentity } from './member-identity.ts';

export interface GroupSessionMember extends GroupMlsMember {
  signingKey: string;
}
type SignedStage = Extract<GroupStageManifest, { version: 3 }>;
export interface GroupSessionStage {
  id: string;
  manifest: SignedStage;
}
export interface SealedGroupSession {
  mlsId: string;
  roster: GroupSessionMember[];
  snapshot: Bytes;
  stage: GroupSessionStage | null;
  treeLayout: Bytes | null;
}
export interface PendingGroupStage {
  kind: 'stage';
  prepared: PreparedGroupStage;
  objects: GroupStageObjects;
  nextRoster: GroupSessionMember[];
  nextTreeLayout: Bytes | null;
}
export interface PendingGroupMessage {
  kind: 'message';
  head: string;
  proof: GroupHistoryCopyProof;
  bytes: Bytes;
}
export interface GroupMessageReceipt {
  id: string;
  hash: string;
  live: boolean;
}

export function groupMessageReceipt(
  value: unknown,
): GroupMessageReceipt | null {
  if (value == null) return null;
  const data = object(value);
  keys(data, ['id', 'hash', 'live']);
  if (typeof data['live'] !== 'boolean') throw invalidCheckpoint();
  return {
    id: uuid(data['id']),
    hash: fingerprint(data['hash']),
    live: data['live'],
  };
}

export interface GroupSessionCheckpoint {
  revision: number;
  stageCursor: number;
  stageCursorId?: string | null;
  receivedThrough: number;
  accepted?: GroupMessageReceipt | null;
  session: SealedGroupSession | null;
  pending: PendingGroupStage | PendingGroupMessage | null;
}
interface GroupSessionScope extends ArchiveDevice {
  groupId: string;
}

const maximum = 384 * 1024 * 1024;
const maxSnapshot = 128 * 1024 * 1024;
const maxMetadata = 32 * 1024 * 1024;
const maxTreeLayout = 3_000_000;
const partCount = 9;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const slot = (scope: GroupSessionScope) =>
  `openmls-group-session-v1:${archiveDeviceId(scope)}:${scope.groupId}`;

function invalidCheckpoint(): Error {
  return new Error('Protected group session checkpoint is invalid.');
}

function sessionMember(value: unknown): GroupSessionMember {
  const data = object(value);
  keys(data, ['accountId', 'deviceId', 'keyHash', 'signingKey']);
  return {
    ...groupMlsMember({
      accountId: data['accountId'],
      deviceId: data['deviceId'],
      keyHash: data['keyHash'],
    }),
    signingKey: encodedBytes(data['signingKey'], pilotPublicKeyBytes, true),
  };
}

function sessionRoster(value: unknown): GroupSessionMember[] {
  if (
    !Array.isArray(value) ||
    !value.length ||
    value.length > groupMlsMemberLimit
  )
    throw invalidCheckpoint();
  const members = value.map(sessionMember);
  if (new Set(members.map(archiveDeviceId)).size !== members.length)
    throw invalidCheckpoint();
  return members;
}

function signedStage(value: unknown, groupId: string): SignedStage {
  const manifest = groupStageManifest(value);
  if (manifest.version !== 3 || manifest.groupId !== groupId)
    throw invalidCheckpoint();
  return manifest;
}

function storedStage(
  value: unknown,
  groupId: string,
): GroupSessionStage | null {
  if (value === null) return null;
  const data = object(value);
  keys(data, ['id', 'manifest']);
  return {
    id: fingerprint(data['id']),
    manifest: signedStage(data['manifest'], groupId),
  };
}

function optionalLayout(bytes: Bytes): Bytes | null {
  if (bytes.length > maxTreeLayout) throw invalidCheckpoint();
  return bytes.length ? bytes : null;
}

function storedSession(
  value: unknown,
  scope: GroupSessionScope,
  snapshot: Bytes,
  layout: Bytes,
): SealedGroupSession | null {
  if (value === null) {
    if (snapshot.length || layout.length) throw invalidCheckpoint();
    return null;
  }
  const data = object(value);
  keys(data, ['mlsId', 'roster', 'stage']);
  const mlsId = encodedBytes(data['mlsId'], 16, true);
  const stage = storedStage(data['stage'], scope.groupId);
  if (
    !snapshot.length ||
    snapshot.length > maxSnapshot ||
    (stage && stage.manifest.mlsId !== mlsId)
  )
    throw invalidCheckpoint();
  return {
    mlsId,
    roster: sessionRoster(data['roster']),
    stage,
    snapshot,
    treeLayout: optionalLayout(layout),
  };
}

function restoreTreeBlocks(
  raw: unknown,
  refs: readonly GroupTreeBlockRef[],
  bytes: Bytes,
): Map<string, Bytes> {
  if (!Array.isArray(raw) || raw.length > refs.length)
    throw invalidCheckpoint();
  const references = new Map(refs.map((ref) => [ref.hash, ref]));
  const blocks = new Map<string, Bytes>();
  let offset = 0;
  for (const value of raw) {
    const hash = fingerprint(value);
    const ref = references.get(hash);
    if (!ref || blocks.has(hash) || offset + ref.bytes > bytes.length)
      throw invalidCheckpoint();
    blocks.set(hash, bytes.subarray(offset, offset + ref.bytes));
    offset += ref.bytes;
  }
  if (offset !== bytes.length) throw invalidCheckpoint();
  return blocks;
}

function checkPartLength(bytes: Bytes, expected: number) {
  if (bytes.length !== expected) throw invalidCheckpoint();
}

function restoreStageObjects(
  manifest: SignedStage,
  parts: Bytes[],
  blockHashes: unknown,
): GroupStageObjects {
  const commit = parts[0]!;
  const welcome = parts[1]!;
  const sealed = parts[2]!;
  checkPartLength(commit, manifest.commit.bytes);
  checkPartLength(welcome, manifest.welcome?.bytes ?? 0);
  checkPartLength(sealed, manifest.tree?.layout.bytes ?? 0);
  const blocks = restoreTreeBlocks(
    blockHashes,
    manifest.tree?.blocks ?? [],
    parts[3]!,
  );
  return {
    commit,
    welcome: manifest.welcome ? welcome : null,
    ...(manifest.tree
      ? { tree: { sealed, references: manifest.tree.blocks, blocks } }
      : {}),
  };
}

function storedPending(
  value: unknown,
  scope: GroupSessionScope,
  parts: Bytes[],
): GroupSessionCheckpoint['pending'] {
  if (value === null) return null;
  const data = object(value);
  if (data['kind'] === 'message') {
    keys(data, ['kind', 'head', 'proof']);
    const proof = groupHistoryCopyProof(data['proof']);
    const bytes = parts[5]!;
    if (
      proof.manifest.scope.groupId !== scope.groupId ||
      bytes.length !== proof.manifest.ciphertext.bytes
    )
      throw invalidCheckpoint();
    return { kind: 'message', head: fingerprint(data['head']), proof, bytes };
  }
  keys(data, ['kind', 'id', 'proof', 'roster', 'blocks']);
  if (data['kind'] !== 'stage') throw invalidCheckpoint();
  const proof = groupStageProof(data['proof']);
  const manifest = signedStage(proof.manifest, scope.groupId);
  return {
    kind: 'stage',
    prepared: { id: fingerprint(data['id']), proof },
    objects: restoreStageObjects(manifest, parts, data['blocks']),
    nextRoster: sessionRoster(data['roster']),
    nextTreeLayout: optionalLayout(parts[4]!),
  };
}

async function validateStagePin(
  stage: GroupSessionStage,
  roster: readonly GroupSessionMember[],
  scope: GroupSessionScope,
) {
  if (
    stage.manifest.groupId !== scope.groupId ||
    (await groupStageId(stage.manifest)) !== stage.id ||
    (await groupMlsRosterHash(roster)) !== stage.manifest.change.rosterHash
  )
    throw invalidCheckpoint();
}

async function validatePendingStage(
  scope: GroupSessionScope,
  state: GroupSessionCheckpoint,
  pending: PendingGroupStage,
) {
  const { session, stageCursor } = state;
  const manifest = signedStage(pending.prepared.proof.manifest, scope.groupId);
  if (
    !session ||
    manifest.mlsId !== session.mlsId ||
    manifest.sequence !== stageCursor + 1 ||
    (session.stage && manifest.previous !== session.stage.id)
  )
    throw invalidCheckpoint();
  await validateStagePin(
    { id: pending.prepared.id, manifest },
    pending.nextRoster,
    scope,
  );
}

function validatePendingMessage(
  scope: GroupSessionScope,
  pending: PendingGroupMessage,
  session: SealedGroupSession | null,
) {
  const manifest = pending.proof.manifest;
  if (
    manifest.scope.groupId !== scope.groupId ||
    manifest.scope.sender !== scope.accountId ||
    manifest.scope.device !== scope.deviceId ||
    pending.bytes.length !== manifest.ciphertext.bytes
  )
    throw invalidCheckpoint();
  if (
    groupHistoryHasLive(manifest) &&
    (session?.stage?.id !== manifest.live.stage ||
      session.mlsId !== manifest.live.mlsId)
  )
    throw invalidCheckpoint();
}

async function validateSessionCursor(
  scope: GroupSessionScope,
  state: GroupSessionCheckpoint,
) {
  const { session, stageCursor, stageCursorId } = state;
  if (!stageCursor && stageCursorId) throw invalidCheckpoint();
  if (session?.stage) {
    if (
      (stageCursorId && stageCursorId !== session.stage.id) ||
      session.stage.manifest.sequence !== stageCursor ||
      session.stage.manifest.mlsId !== session.mlsId
    )
      throw invalidCheckpoint();
    await validateStagePin(session.stage, session.roster, scope);
  }
}

async function validateCheckpoint(
  scope: GroupSessionScope,
  state: GroupSessionCheckpoint,
) {
  await validateSessionCursor(scope, state);
  const { pending, session } = state;
  if (pending?.kind === 'stage')
    await validatePendingStage(scope, state, pending);
  if (pending?.kind === 'message')
    validatePendingMessage(scope, pending, session);
}

function storedCursorId(header: Record<string, unknown>) {
  if (!Object.hasOwn(header, 'stageCursorId')) return {};
  return {
    stageCursorId:
      header['stageCursorId'] === null
        ? null
        : fingerprint(header['stageCursorId']),
  };
}
function parseCheckpoint(
  scope: GroupSessionScope,
  stored: NonNullable<Awaited<ReturnType<typeof readChunkedDeviceCheckpoint>>>,
) {
  if (
    stored.parts.length !== partCount ||
    stored.parts[0]!.length > maxMetadata
  )
    throw invalidCheckpoint();
  const header = object(JSON.parse(decoder.decode(stored.parts[0])));
  keys(header, [
    'stageCursor',
    ...(Object.hasOwn(header, 'stageCursorId') ? ['stageCursorId'] : []),
    'receivedThrough',
    'session',
    'pending',
    ...(Object.hasOwn(header, 'accepted') ? ['accepted'] : []),
  ]);
  const state = {
    revision: stored.revision,
    stageCursor: integer(header['stageCursor'], Number.MAX_SAFE_INTEGER),
    ...storedCursorId(header),
    receivedThrough: integer(
      header['receivedThrough'],
      Number.MAX_SAFE_INTEGER,
    ),
    accepted: groupMessageReceipt(header['accepted']),
    session: storedSession(
      header['session'],
      scope,
      stored.parts[1]!,
      stored.parts[2]!,
    ),
    pending: storedPending(header['pending'], scope, stored.parts.slice(3)),
  };
  return state;
}

export async function loadGroupSessionCheckpoint(
  scope: GroupSessionScope,
): Promise<GroupSessionCheckpoint> {
  const stored = await readChunkedDeviceCheckpoint({
    slot: slot(scope),
    maximum,
  });
  if (!stored)
    return {
      revision: 0,
      stageCursor: 0,
      receivedThrough: 0,
      session: null,
      pending: null,
    };
  try {
    const state = parseCheckpoint(scope, stored);
    await validateCheckpoint(scope, state);
    return state;
  } catch (error) {
    for (const part of stored.parts) part.fill(0);
    throw error;
  } finally {
    stored.parts[0]?.fill(0);
  }
}

function concatBlocks(blocks: ReadonlyMap<string, Bytes> | undefined): Bytes {
  if (!blocks) return new Uint8Array();
  const size = [...blocks.values()].reduce(
    (sum, bytes) => sum + bytes.length,
    0,
  );
  const joined = new Uint8Array(size);
  let offset = 0;
  for (const bytes of blocks.values()) {
    joined.set(bytes, offset);
    offset += bytes.length;
  }
  return joined;
}

function pendingHeader(pending: GroupSessionCheckpoint['pending']) {
  if (!pending) return null;
  if (pending.kind === 'message')
    return { kind: pending.kind, head: pending.head, proof: pending.proof };
  return {
    kind: pending.kind,
    id: pending.prepared.id,
    proof: pending.prepared.proof,
    roster: pending.nextRoster,
    blocks: [...(pending.objects.tree?.blocks.keys() ?? [])],
  };
}

function sessionHeader(session: SealedGroupSession | null) {
  if (!session) return null;
  const { mlsId, roster, stage } = session;
  return { mlsId, roster, stage };
}

function sessionParts(session: SealedGroupSession | null): Bytes[] {
  const empty = new Uint8Array();
  if (!session) return [empty, empty];
  if (session.snapshot.length > maxSnapshot) throw invalidCheckpoint();
  return [session.snapshot, session.treeLayout ?? empty];
}

function pendingParts(pending: GroupSessionCheckpoint['pending']): Bytes[] {
  const empty = new Uint8Array();
  if (!pending) return [empty, empty, empty, empty, empty, empty];
  if (pending.kind === 'message')
    return [empty, empty, empty, empty, empty, pending.bytes];
  const { objects, nextTreeLayout } = pending;
  return [
    objects.commit,
    objects.welcome ?? empty,
    objects.tree?.sealed ?? empty,
    concatBlocks(objects.tree?.blocks),
    nextTreeLayout ?? empty,
    empty,
  ];
}

function checkpointParts(state: GroupSessionCheckpoint): Bytes[] {
  const { session, pending, stageCursor, receivedThrough } = state;
  const header = encoder.encode(
    JSON.stringify({
      stageCursor,
      stageCursorId: state.stageCursorId ?? session?.stage?.id ?? null,
      receivedThrough,
      accepted: state.accepted ?? null,
      session: sessionHeader(session),
      pending: pendingHeader(pending),
    }),
  );
  if (header.length > maxMetadata) throw invalidCheckpoint();
  return [header, ...sessionParts(session), ...pendingParts(pending)];
}

/** Preserve the exact pending publication and the corresponding ratchet state atomically. */
export async function persistGroupSessionCheckpoint(
  scope: GroupSessionScope,
  state: GroupSessionCheckpoint,
): Promise<void> {
  await validateCheckpoint(scope, state);
  const parts = checkpointParts(state);
  try {
    if (
      !(await commitChunkedDeviceCheckpoint({
        slot: slot(scope),
        maximum,
        expected: state.revision,
        parts,
      }))
    )
      throw new Error(
        'Protected group session changed before saving. Try again.',
      );
    state.revision++;
  } finally {
    parts[0]!.fill(0);
    parts[6]!.fill(0);
  }
}

/** The caller owns the WASM roster until all dependent work has finished. */
export function openGroupSessionRoster(
  runtime: OpenMlsBindings,
  members: readonly GroupSessionMember[],
): OpenMlsConversationRoster {
  const roster = new runtime.ConversationRoster();
  try {
    for (const member of members)
      roster.add_device(
        memberIdentity(member),
        base64(member.signingKey, pilotPublicKeyBytes),
      );
    return roster;
  } catch (error) {
    roster.free();
    throw error;
  }
}

function withGroupSessionRoster<T>(
  runtime: OpenMlsBindings,
  members: readonly GroupSessionMember[],
  work: (roster: OpenMlsConversationRoster) => T,
): T {
  const roster = openGroupSessionRoster(runtime, members);
  try {
    return work(roster);
  } finally {
    roster.free();
  }
}

export function captureGroupSessionState(
  runtime: OpenMlsBindings,
  device: OpenMlsDevice,
  members: readonly GroupSessionMember[],
): Bytes {
  if (!device.export_conversation_for_sealing) throw invalidCheckpoint();
  return withGroupSessionRoster(runtime, members, (roster) =>
    device.export_conversation_for_sealing!(roster),
  );
}

export function restoreGroupSessionState(
  runtime: OpenMlsBindings,
  local: ArchiveDevice,
  session: SealedGroupSession,
): OpenMlsDevice {
  if (!runtime.DirectDevice.restore_conversation) throw invalidCheckpoint();
  return withGroupSessionRoster(runtime, session.roster, (roster) =>
    runtime.DirectDevice.restore_conversation!(
      memberIdentity(local),
      base64(session.mlsId, 16),
      session.snapshot,
      roster,
    ),
  );
}

function disposeStageObjects(objects: GroupStageObjects) {
  objects.commit.fill(0);
  objects.welcome?.fill(0);
  if (!objects.tree) return;
  objects.tree.sealed.fill(0);
  for (const bytes of objects.tree.blocks.values()) bytes.fill(0);
}

function disposePending(pending: GroupSessionCheckpoint['pending']) {
  if (!pending) return;
  if (pending.kind === 'message') {
    pending.bytes.fill(0);
    return;
  }
  pending.nextTreeLayout?.fill(0);
  disposeStageObjects(pending.objects);
}

export function disposeGroupSessionCheckpoint(
  state: GroupSessionCheckpoint,
): void {
  if (state.session) {
    state.session.snapshot.fill(0);
    state.session.treeLayout?.fill(0);
  }
  disposePending(state.pending);
}
