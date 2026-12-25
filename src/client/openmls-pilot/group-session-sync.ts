import { base64, encode, keys, object } from '../../shared/account/index.ts';
import { fingerprint } from '../../shared/devices/index.ts';
import type { DirectoryEvent } from '../../shared/devices/index.ts';
import { groupEventHash } from '../../shared/groups/index.ts';
import type { GroupEvent } from '../../shared/groups/index.ts';
import { archiveDeviceId } from '../../shared/openmls-pilot/archive-access.ts';
import type { ArchiveDevice } from '../../shared/openmls-pilot/archive-access.ts';
import { groupMlsRosterHash } from '../../shared/openmls-pilot/group-membership.ts';
import type { GroupMlsMember } from '../../shared/openmls-pilot/group-membership.ts';
import type { GroupStageManifest } from '../../shared/openmls-pilot/group-stage.ts';
import { groupTreeContext } from '../../shared/openmls-pilot/group-tree.ts';
import { pilotPublicKeyBytes } from '../../shared/openmls-pilot/index.ts';
import { integer } from '../../shared/vault/index.ts';
import type { Bytes, OpenMlsBindings, OpenMlsDevice } from './bindings.ts';
import {
  knownPilotPackages,
  openGroupPilotKeyPackage,
  retirePilotPackages,
} from './device-package-pool.ts';
import { readGroupMembershipRoster } from './group-membership.ts';
import { verifyGroupPublisher } from './group-publisher.ts';
import {
  captureGroupSessionState,
  disposeGroupSessionCheckpoint,
  loadGroupSessionCheckpoint,
  openGroupSessionRoster,
  persistGroupSessionCheckpoint,
  restoreGroupSessionState,
} from './group-session-checkpoint.ts';
import type {
  GroupSessionCheckpoint,
  GroupSessionMember,
  GroupSessionStage,
  SealedGroupSession,
} from './group-session-checkpoint.ts';
import { readGroupStage, readGroupStageManifest } from './group-stage.ts';
import type { GroupStagePort } from './group-stage.ts';
import {
  importTreeKey,
  openTreeLayout,
  snapshotGroupTreeLayout,
} from './group-tree.ts';
import { joinProtectedTree } from './group-tree-join.ts';
import { memberIdentity } from './member-identity.ts';

export interface GroupSessionSyncInput {
  runtime: OpenMlsBindings;
  request: GroupStagePort;
  local: ArchiveDevice;
  group: GroupEvent;
  history: (accountId: string) => Promise<readonly DirectoryEvent[]>;
  groupAt: (head: string) => Promise<GroupEvent>;
}

type SignedStage = Extract<GroupStageManifest, { version: 3 }>;
type LocalScope = ArchiveDevice & { groupId: string };
type ReadStage = Awaited<ReturnType<typeof readGroupStage>>;

interface SyncContext {
  input: GroupSessionSyncInput;
  scope: LocalScope;
  head: string;
}

interface StageEntry {
  id: string;
  sequence: number;
}

function invalidStage(): Error {
  return new Error('Protected group session history changed.');
}

function resetStagePage(data: Record<string, unknown>) {
  if (
    !Array.isArray(data['items']) ||
    data['items'].length ||
    data['next'] !== null
  )
    throw invalidStage();
  return { items: [], next: null, reset: true };
}
function stagePage(raw: unknown, after: number) {
  const data = object(raw);
  keys(data, [
    'items',
    'next',
    ...(Object.hasOwn(data, 'reset') ? ['reset'] : []),
  ]);
  if (data['reset'] === true) {
    return resetStagePage(data);
  }
  if (data['reset'] !== undefined) throw invalidStage();
  if (!Array.isArray(data['items']) || data['items'].length > 16)
    throw invalidStage();
  let sequence = after;
  const items = data['items'].map((value: unknown) => {
    const entry = object(value);
    keys(entry, ['id', 'sequence']);
    const next = integer(entry['sequence'], Number.MAX_SAFE_INTEGER);
    if (next <= sequence) throw invalidStage();
    sequence = next;
    return { id: fingerprint(entry['id']), sequence };
  });
  const next =
    data['next'] === null
      ? null
      : integer(data['next'], Number.MAX_SAFE_INTEGER);
  if (next !== null && (!items.length || next !== sequence))
    throw invalidStage();
  return { items, next, reset: false };
}

async function verifiedGroupEvent(
  context: SyncContext,
  manifest: GroupStageManifest,
) {
  const event = await context.input.groupAt(manifest.head);
  if (
    event.groupId !== context.scope.groupId ||
    (await groupEventHash(event)) !== manifest.head ||
    !event.members.some(({ accountId }) => accountId === manifest.publisher)
  )
    throw invalidStage();
  return event;
}

async function publisherKey(
  context: SyncContext,
  manifest: GroupStageManifest,
  id: string,
) {
  const { input, scope, head } = context;
  await verifiedGroupEvent(context, manifest);
  const device = { accountId: manifest.publisher, deviceId: manifest.device };
  return verifyGroupPublisher({
    runtime: input.runtime,
    device,
    history: await input.history(device.accountId),
    access: await input.request('group-pilot-stage-authority', {
      groupId: scope.groupId,
      head,
      id,
    }),
  });
}

async function stageMembership(context: SyncContext, stage: GroupSessionStage) {
  const { input, scope, head } = context;
  const { manifest, id } = stage;
  const event = await verifiedGroupEvent(context, manifest);
  const currentAccounts = new Set(
    event.members.map(({ accountId }) => accountId),
  );
  const admitted = new Set(manifest.change.additions.map(archiveDeviceId));
  const members = await readGroupMembershipRoster({
    request: input.request,
    scope: { groupId: scope.groupId, head, id },
    manifest,
    verify: async (member, key, access) => {
      if (
        admitted.has(archiveDeviceId(member)) &&
        !currentAccounts.has(member.accountId)
      )
        throw invalidStage();
      const proved = await verifyGroupPublisher({
        runtime: input.runtime,
        device: member,
        history: await input.history(member.accountId),
        access,
      });
      if (encode(proved) !== encode(key)) throw invalidStage();
    },
  });
  return members.map(({ accountId, deviceId, keyHash, signingKey }) => ({
    accountId,
    deviceId,
    keyHash,
    signingKey: encode(signingKey),
  }));
}

function selectMembers(
  members: readonly GroupSessionMember[],
  wanted: readonly GroupMlsMember[],
): GroupSessionMember[] {
  const index = new Map(
    members.map((member) => [archiveDeviceId(member), member]),
  );
  return wanted.map((member) => {
    const result = index.get(archiveDeviceId(member));
    if (!result || result.keyHash !== member.keyHash) throw invalidStage();
    return result;
  });
}

async function verifyDelta(
  current: SealedGroupSession,
  stage: SignedStage,
  roster: GroupSessionMember[],
) {
  if (
    current.stage?.id !== stage.previous ||
    current.mlsId !== stage.mlsId ||
    stage.change.host
  )
    throw invalidStage();
  const additions = selectMembers(roster, stage.change.additions);
  const removals = selectMembers(current.roster, stage.change.removals);
  const removed = new Set(removals.map(archiveDeviceId));
  const projected = [
    ...current.roster.filter((member) => !removed.has(archiveDeviceId(member))),
    ...additions,
  ];
  if ((await groupMlsRosterHash(projected)) !== stage.change.rosterHash)
    throw invalidStage();
  return { additions, removals };
}

function captureSession(input: {
  context: SyncContext;
  stage: GroupSessionStage;
  roster: GroupSessionMember[];
  device: OpenMlsDevice;
  treeLayout: Bytes | null;
}): SealedGroupSession {
  const { context, stage, roster, device, treeLayout } = input;
  try {
    return {
      mlsId: stage.manifest.mlsId,
      stage,
      roster,
      treeLayout,
      snapshot: captureGroupSessionState(context.input.runtime, device, roster),
    };
  } catch (error) {
    treeLayout?.fill(0);
    throw error;
  }
}

async function joinStage(input: {
  context: SyncContext;
  stage: GroupSessionStage;
  downloaded: ReadStage;
  roster: GroupSessionMember[];
  addition: GroupMlsMember & { packageHash: string };
}) {
  const { context, stage, downloaded, roster, addition } = input;
  const { runtime, local } = context.input;
  const member = selectMembers(roster, [addition])[0]!;
  const device = await openGroupPilotKeyPackage(
    { runtime, locator: local },
    base64(member.signingKey, pilotPublicKeyBytes),
    addition.packageHash,
  );
  if (!device) return null;
  try {
    const wasmRoster = openGroupSessionRoster(runtime, roster);
    try {
      if (!downloaded.objects.welcome || !downloaded.tree) throw invalidStage();
      const layout = await joinProtectedTree({
        device,
        scope: stage.manifest,
        welcome: downloaded.objects.welcome,
        roster: wasmRoster,
        delivery: downloaded.tree,
      });
      try {
        return captureSession({
          context,
          stage,
          roster,
          device,
          treeLayout: snapshotGroupTreeLayout(stage.manifest, layout),
        });
      } finally {
        layout.dispose();
      }
    } finally {
      wasmRoster.free();
    }
  } finally {
    device.free();
  }
}

async function captureUpdatedLayout(
  current: SealedGroupSession,
  stage: GroupSessionStage,
  downloaded: ReadStage,
  device: OpenMlsDevice,
): Promise<Bytes | null> {
  if (!downloaded.tree) return current.treeLayout?.slice() ?? null;
  const key = await importTreeKey(
    device.current_tree_key!(groupTreeContext(stage.manifest)),
  );
  const layout = await openTreeLayout({
    scope: stage.manifest,
    ...downloaded.tree,
    key,
  });
  try {
    return snapshotGroupTreeLayout(stage.manifest, layout);
  } finally {
    layout.dispose();
  }
}

async function applyStage(input: {
  context: SyncContext;
  current: SealedGroupSession;
  stage: GroupSessionStage;
  downloaded: ReadStage;
  roster: GroupSessionMember[];
  publisher: Bytes;
}): Promise<SealedGroupSession> {
  const { context, current, stage, downloaded, roster, publisher } = input;
  const { runtime, local } = context.input;
  const delta = await verifyDelta(current, stage.manifest, roster);
  const device = restoreGroupSessionState(runtime, local, current);
  try {
    const additions = openGroupSessionRoster(runtime, delta.additions);
    try {
      const removals = openGroupSessionRoster(runtime, delta.removals);
      try {
        device.apply_staged_change!(
          downloaded.objects.commit,
          memberIdentity({
            accountId: stage.manifest.publisher,
            deviceId: stage.manifest.device,
          }),
          publisher,
          additions,
          removals,
        );
      } finally {
        removals.free();
      }
    } finally {
      additions.free();
    }
    const treeLayout = await captureUpdatedLayout(
      current,
      stage,
      downloaded,
      device,
    );
    return captureSession({ context, stage, roster, device, treeLayout });
  } finally {
    device.free();
  }
}

async function readStage(
  context: SyncContext,
  state: GroupSessionCheckpoint,
  entry: StageEntry,
) {
  const { input, scope, head } = context;
  let signingKey: Promise<Bytes> | undefined;
  const publisher = (manifest: GroupStageManifest) =>
    (signingKey ??= publisherKey(context, manifest, entry.id));
  const reader = {
    request: input.request,
    scope: { groupId: scope.groupId, head, id: entry.id },
    publisher,
    verify: input.runtime.verify_identity_signature,
  };
  const manifest = await readGroupStageManifest(reader);
  if (manifest.sequence !== entry.sequence) throw invalidStage();
  if (manifest.version !== 3) {
    if (state.session) throw invalidStage();
    return { session: null, consumed: null };
  }
  const stage = { id: entry.id, manifest };
  const addition = manifest.change.additions.find(
    (member) => archiveDeviceId(member) === archiveDeviceId(input.local),
  );
  if (
    !state.session &&
    (!addition ||
      !(await knownPilotPackages(input.local)).includes(addition.packageHash))
  )
    return { session: null, consumed: null };
  const roster = await stageMembership(context, stage);
  const downloaded = await readGroupStage({
    ...reader,
    omitWelcome: Boolean(state.session),
  });
  if (!state.session) {
    const session = await joinStage({
      context,
      stage,
      downloaded,
      roster,
      addition: addition!,
    });
    return { session, consumed: session ? addition!.packageHash : null };
  }
  if (entry.sequence !== state.stageCursor + 1) throw invalidStage();
  const session = await applyStage({
    context,
    current: state.session,
    stage,
    downloaded,
    roster,
    publisher: await publisher(manifest),
  });
  return { session, consumed: null };
}

async function commitStage(
  context: SyncContext,
  state: GroupSessionCheckpoint,
  entry: StageEntry,
) {
  const { session, consumed } = await readStage(context, state, entry);
  const next = {
    ...state,
    stageCursor: entry.sequence,
    stageCursorId: entry.id,
    session,
  };
  try {
    await persistGroupSessionCheckpoint(context.scope, next);
  } catch (error) {
    disposeGroupSessionCheckpoint(next);
    throw error;
  }
  disposeGroupSessionCheckpoint(state);
  try {
    if (consumed) await retirePilotPackages(context.input.local, [consumed]);
    return next;
  } catch (error) {
    disposeGroupSessionCheckpoint(next);
    throw error;
  }
}

async function resetSessionCursor(
  context: SyncContext,
  state: GroupSessionCheckpoint,
) {
  const next = { ...state, stageCursor: 0, stageCursorId: null, session: null };
  await persistGroupSessionCheckpoint(context.scope, next);
  disposeGroupSessionCheckpoint(state);
  return next;
}

/** A small verified page is applied at a time; restricted archive delivery remains independent. */
function currentStage(state: GroupSessionCheckpoint) {
  return state.session?.stage ?? null;
}
function stageAnchor(state: GroupSessionCheckpoint) {
  return state.stageCursorId ?? currentStage(state)?.id ?? null;
}
async function retirePreviousPackage(
  input: GroupSessionSyncInput,
  state: GroupSessionCheckpoint,
) {
  const previous = currentStage(state)?.manifest.change.additions.find(
    (member) => archiveDeviceId(member) === archiveDeviceId(input.local),
  );
  if (previous) await retirePilotPackages(input.local, [previous.packageHash]);
}
async function requestStagePage(
  context: SyncContext,
  state: GroupSessionCheckpoint,
) {
  return stagePage(
    await context.input.request('group-pilot-stage-list', {
      groupId: context.scope.groupId,
      head: context.head,
      after: state.stageCursor,
      anchor: stageAnchor(state),
    }),
    state.stageCursor,
  );
}
export async function synchronizeGroupSession(input: GroupSessionSyncInput) {
  const scope = { ...input.local, groupId: input.group.groupId };
  const head = await groupEventHash(input.group);
  const context = { input, scope, head };
  let state = await loadGroupSessionCheckpoint(scope);
  try {
    if (state.pending)
      return {
        stage: currentStage(state),
        pending: true,
        more: false,
      };
    await retirePreviousPackage(input, state);
    if (state.stageCursor && !stageAnchor(state))
      state = await resetSessionCursor(context, state);
    const page = await requestStagePage(context, state);
    if (page.reset) {
      state = await resetSessionCursor(context, state);
      return { stage: null, pending: false, more: true };
    }
    for (const entry of page.items)
      state = await commitStage(context, state, entry);
    return {
      stage: currentStage(state),
      pending: false,
      more: page.next !== null,
    };
  } finally {
    disposeGroupSessionCheckpoint(state);
  }
}
