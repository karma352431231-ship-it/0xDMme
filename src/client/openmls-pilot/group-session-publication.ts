import { AccountError, base64, encode } from '../../shared/account/index.ts';
import { digest } from '../../shared/devices/index.ts';
import { groupEventHash } from '../../shared/groups/index.ts';
import { archiveDeviceId } from '../../shared/openmls-pilot/archive-access.ts';
import type { GroupMlsMember } from '../../shared/openmls-pilot/group-membership.ts';
import type { GroupStageScope } from '../../shared/openmls-pilot/group-stage.ts';
import { groupTreeContext } from '../../shared/openmls-pilot/group-tree.ts';
import { pilotPublicKeyBytes } from '../../shared/openmls-pilot/index.ts';
import type { Bytes, OpenMlsDevice } from './bindings.ts';
import { openPilotDevice } from './device-custody.ts';
import { planGroupAdmission } from './group-admission-planner.ts';
import type { GroupAdmissionPlan } from './group-admission-planner.ts';
import { prepareGroupMembershipChange } from './group-membership.ts';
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
  PendingGroupStage,
  SealedGroupSession,
} from './group-session-checkpoint.ts';
import { synchronizeGroupSession } from './group-session-sync.ts';
import type { GroupSessionSyncInput } from './group-session-sync.ts';
import {
  prepareGroupStage,
  readGroupStageManifest,
  uploadGroupStage,
} from './group-stage.ts';
import type { GroupStageObjects } from './group-stage.ts';
import {
  importTreeKey,
  restoreGroupTreeLayout,
  sealGroupTree,
  snapshotGroupTreeLayout,
} from './group-tree.ts';
import { memberIdentity } from './member-identity.ts';

type LocalScope = GroupSessionSyncInput['local'] & { groupId: string };
interface PublicationContext {
  input: GroupSessionSyncInput;
  scope: LocalScope;
  head: string;
}

function invalidPublication(): Error {
  return new Error('Protected group publication state differs.');
}

function rosterIdentity(member: GroupSessionMember): GroupMlsMember {
  const { accountId, deviceId, keyHash } = member;
  return { accountId, deviceId, keyHash };
}

async function publisherMember(
  input: GroupSessionSyncInput,
  device: OpenMlsDevice,
): Promise<GroupSessionMember> {
  const signingKey = encode(device.signing_key());
  return {
    accountId: input.local.accountId,
    deviceId: input.local.deviceId,
    signingKey,
    keyHash: await digest(signingKey),
  };
}

function stageScope(
  context: PublicationContext,
  state: GroupSessionCheckpoint,
  plan: GroupAdmissionPlan,
  device: OpenMlsDevice,
): GroupStageScope {
  return {
    groupId: context.scope.groupId,
    head: context.head,
    cut: plan.cut,
    mlsId: encode(device.session_id()),
    sequence: state.stageCursor + 1,
    previous: state.session?.stage?.id ?? plan.session?.id ?? null,
    publisher: context.scope.accountId,
    device: context.scope.deviceId,
  };
}

async function sealStagedTree(input: {
  context: PublicationContext;
  scope: GroupStageScope;
  current: SealedGroupSession | null;
  device: OpenMlsDevice;
}) {
  const { context, scope, current, device } = input;
  const previous = current?.treeLayout
    ? restoreGroupTreeLayout(scope, current.treeLayout)
    : undefined;
  try {
    const tree = await sealGroupTree({
      runtime: context.input.runtime,
      scope,
      tree: device.export_staged_ratchet_tree!(),
      key: await importTreeKey(
        device.staged_tree_key!(groupTreeContext(scope)),
      ),
      ...(previous && { previous }),
    });
    try {
      return { tree, layout: snapshotGroupTreeLayout(scope, tree.layout) };
    } finally {
      tree.layout.dispose();
    }
  } finally {
    previous?.dispose();
  }
}

async function sealAdmissionTree(input: {
  context: PublicationContext;
  scope: GroupStageScope;
  current: SealedGroupSession | null;
  device: OpenMlsDevice;
  plan: GroupAdmissionPlan;
}) {
  const { context, device, plan } = input;
  const additions = openGroupSessionRoster(
    context.input.runtime,
    plan.additions.map(({ member }) => member),
  );
  try {
    for (const { member, record } of plan.additions)
      additions.set_key_package(
        memberIdentity(member),
        base64(record.body.keyPackage, 48 * 1024),
      );
    const pending = device.stage_admission!(additions);
    try {
      const { tree, layout } = await sealStagedTree(input);
      return {
        objects: {
          commit: pending.take_commit(),
          welcome: pending.take_welcome(),
          tree,
        },
        layout,
      };
    } finally {
      pending.free();
    }
  } finally {
    additions.free();
  }
}

async function stageObjects(input: {
  context: PublicationContext;
  scope: GroupStageScope;
  current: SealedGroupSession | null;
  device: OpenMlsDevice;
  plan: GroupAdmissionPlan;
}): Promise<{ objects: GroupStageObjects; layout: Bytes | null }> {
  const { context, device, plan } = input;
  if (plan.additions.length) return sealAdmissionTree(input);
  if (!plan.removals.length)
    return {
      objects: { commit: device.stage_directory_update!(), welcome: null },
      layout: null,
    };
  const removals = openGroupSessionRoster(context.input.runtime, plan.removals);
  try {
    return {
      objects: { commit: device.stage_removal!(removals), welcome: null },
      layout: null,
    };
  } finally {
    removals.free();
  }
}

function nextMembers(
  current: readonly GroupSessionMember[],
  plan: GroupAdmissionPlan,
) {
  const removed = new Set(plan.removals.map(archiveDeviceId));
  return [
    ...current.filter((member) => !removed.has(archiveDeviceId(member))),
    ...plan.additions.map(({ member }) => member),
  ];
}

async function preparePublisher(
  context: PublicationContext,
  existing: SealedGroupSession | null,
) {
  const { runtime, local } = context.input;
  if (existing)
    return {
      device: restoreGroupSessionState(runtime, local, existing),
      host: null,
      current: existing.roster,
    };
  const device = await openPilotDevice(runtime, local);
  try {
    device.initialize_staged_conversation!(false);
    const host = await publisherMember(context.input, device);
    return { device, host, current: [host] };
  } catch (error) {
    device.free();
    throw error;
  }
}

async function prepareStage(
  context: PublicationContext,
  state: GroupSessionCheckpoint,
  plan: GroupAdmissionPlan,
): Promise<GroupSessionCheckpoint> {
  const existing = state.session;
  const { device, host, current } = await preparePublisher(context, existing);
  try {
    const scope = stageScope(context, state, plan, device);
    const { objects, layout } = await stageObjects({
      context,
      scope,
      current: existing,
      device,
      plan,
    });
    try {
      const change = await prepareGroupMembershipChange({
        current: existing ? current : [],
        host: host ? rosterIdentity(host) : null,
        additions: plan.additions.map(({ addition }) => addition),
        removals: plan.removals.map(rosterIdentity),
      });
      const prepared = await prepareGroupStage({
        scope,
        objects,
        device,
        change,
      });
      const pending: PendingGroupStage = {
        kind: 'stage',
        prepared,
        objects,
        nextRoster: nextMembers(current, plan),
        nextTreeLayout: layout,
      };
      return {
        ...state,
        session: stagedPublisherSession(context, existing, current, device),
        pending,
      };
    } catch (error) {
      layout?.fill(0);
      throw error;
    }
  } finally {
    device.free();
  }
}

function stagedPublisherSession(
  context: PublicationContext,
  existing: SealedGroupSession | null,
  current: GroupSessionMember[],
  device: OpenMlsDevice,
): SealedGroupSession {
  return {
    mlsId: encode(device.session_id()),
    stage: existing?.stage ?? null,
    roster: current,
    snapshot: captureGroupSessionState(context.input.runtime, device, current),
    treeLayout: existing?.treeLayout?.slice() ?? null,
  };
}

function requirePending(state: GroupSessionCheckpoint) {
  if (!state.session || state.pending?.kind !== 'stage')
    throw invalidPublication();
  return { session: state.session, pending: state.pending };
}

async function acceptedStage(
  context: PublicationContext,
  pending: PendingGroupStage,
  session: SealedGroupSession,
): Promise<boolean> {
  const local = session.roster.find(
    (member) =>
      archiveDeviceId(member) === archiveDeviceId(context.input.local),
  );
  if (!local) throw invalidPublication();
  try {
    const manifest = await readGroupStageManifest({
      request: context.input.request,
      scope: {
        groupId: context.scope.groupId,
        head: context.head,
        id: pending.prepared.id,
      },
      verify: context.input.runtime.verify_identity_signature,
      publisher: (value) => {
        if (
          value.publisher !== local.accountId ||
          value.device !== local.deviceId
        )
          throw invalidPublication();
        return Promise.resolve(base64(local.signingKey, pilotPublicKeyBytes));
      },
    });
    return manifest.version === 3;
  } catch (error) {
    if (error instanceof AccountError && error.status === 404) return false;
    throw error;
  }
}

async function publishPending(
  context: PublicationContext,
  state: GroupSessionCheckpoint,
): Promise<boolean> {
  const { pending, session } = requirePending(state);
  try {
    await uploadGroupStage(
      context.input.request,
      pending.prepared,
      pending.objects,
    );
    return true;
  } catch (error) {
    if (
      !(error instanceof AccountError) ||
      error.code !== 'stale-send-material'
    )
      throw error;
    // A lost acceptance response must never cause a committed MLS epoch to be discarded.
    return acceptedStage(context, pending, session);
  }
}

function rejectedSession(
  context: PublicationContext,
  session: SealedGroupSession,
  device: OpenMlsDevice,
): SealedGroupSession {
  device.discard_staged_change!();
  return {
    ...session,
    snapshot: captureGroupSessionState(
      context.input.runtime,
      device,
      session.roster,
    ),
    treeLayout: session.treeLayout?.slice() ?? null,
  };
}

function acceptedSession(
  context: PublicationContext,
  session: SealedGroupSession,
  pending: PendingGroupStage,
  device: OpenMlsDevice,
): SealedGroupSession {
  const manifest = pending.prepared.proof.manifest;
  if (manifest.version !== 3) throw invalidPublication();
  device.accept_staged_change!();
  return {
    mlsId: manifest.mlsId,
    stage: { id: pending.prepared.id, manifest },
    roster: pending.nextRoster,
    snapshot: captureGroupSessionState(
      context.input.runtime,
      device,
      pending.nextRoster,
    ),
    treeLayout:
      pending.nextTreeLayout?.slice() ?? session.treeLayout?.slice() ?? null,
  };
}

function resolveStagedSession(
  context: PublicationContext,
  state: GroupSessionCheckpoint,
  accepted: boolean,
): GroupSessionCheckpoint {
  const { session, pending } = requirePending(state);
  const { runtime, local } = context.input;
  if (!accepted && !session.stage)
    return { ...state, session: null, pending: null };
  const device = restoreGroupSessionState(runtime, local, session);
  try {
    const next = accepted
      ? acceptedSession(context, session, pending, device)
      : rejectedSession(context, session, device);
    return {
      ...state,
      stageCursor: next.stage?.manifest.sequence ?? state.stageCursor,
      stageCursorId: next.stage?.id ?? state.stageCursorId ?? null,
      session: next,
      pending: null,
    };
  } finally {
    device.free();
  }
}

async function persistReplacement(
  context: PublicationContext,
  previous: GroupSessionCheckpoint,
  next: GroupSessionCheckpoint,
) {
  try {
    await persistGroupSessionCheckpoint(context.scope, next);
  } catch (error) {
    disposeGroupSessionCheckpoint(next);
    throw error;
  }
  disposeGroupSessionCheckpoint(previous);
  return next;
}

async function finishStage(
  context: PublicationContext,
  state: GroupSessionCheckpoint,
) {
  const accepted = await publishPending(context, state);
  const next = resolveStagedSession(context, state, accepted);
  return persistReplacement(context, state, next);
}

function result(
  state: GroupSessionCheckpoint,
  more: boolean,
): { stage: GroupSessionStage | null; more: boolean; pending: boolean } {
  return {
    stage: state.session?.stage ?? null,
    more,
    pending: Boolean(state.pending),
  };
}

function requiresStage(
  state: GroupSessionCheckpoint,
  plan: GroupAdmissionPlan,
): boolean {
  return (
    !state.session?.stage ||
    state.session.stage.manifest.cut !== plan.cut ||
    Boolean(plan.additions.length || plan.removals.length)
  );
}

function staleLocalSession(
  state: GroupSessionCheckpoint,
  plan: GroupAdmissionPlan,
): boolean {
  const stage = state.session?.stage;
  if (!state.session && state.stageCursor > (plan.session?.sequence ?? 0))
    return true;
  return Boolean(
    stage &&
    stage.id !== plan.session?.id &&
    (!plan.session || plan.session.sequence <= state.stageCursor),
  );
}

function waitingForPublisher(
  state: GroupSessionCheckpoint,
  plan: GroupAdmissionPlan,
): boolean {
  return !state.session && Boolean(plan.session?.hasAuthorizedMembers);
}

function matchesCurrentStage(
  state: GroupSessionCheckpoint,
  plan: GroupAdmissionPlan,
): boolean {
  return !state.session || state.session.stage?.id === plan.session?.id;
}

function advanceUnjoinedCursor(
  state: GroupSessionCheckpoint,
  plan: GroupAdmissionPlan,
) {
  if (!state.session) {
    state.stageCursor = plan.session?.sequence ?? 0;
    state.stageCursorId = plan.session?.id ?? null;
  }
}

async function prepareNextAdmission(
  context: PublicationContext,
  state: GroupSessionCheckpoint,
) {
  const plan = await planGroupAdmission(
    context.input,
    state.session?.roster ?? [],
  );
  if (staleLocalSession(state, plan))
    return {
      state: await persistReplacement(context, state, {
        ...state,
        stageCursor: 0,
        stageCursorId: null,
        session: null,
      }),
      more: true,
    };
  if (!matchesCurrentStage(state, plan)) return { state, more: true };
  if (waitingForPublisher(state, plan)) return { state, more: false };
  advanceUnjoinedCursor(state, plan);
  if (!requiresStage(state, plan)) return { state, more: false };
  return {
    state: await persistReplacement(
      context,
      state,
      await prepareStage(context, state, plan),
    ),
    more: true,
  };
}

/** Advance at most one new membership stage after catching up. Call from background preparation. */
export async function advanceGroupAdmission(input: GroupSessionSyncInput) {
  const synchronized = await synchronizeGroupSession(input);
  const scope = { ...input.local, groupId: input.group.groupId };
  const context = { input, scope, head: await groupEventHash(input.group) };
  let state = await loadGroupSessionCheckpoint(scope);
  try {
    if (state.pending) {
      if (state.pending.kind === 'message') return result(state, false);
      state = await finishStage(context, state);
      return result(state, true);
    }
    if (synchronized.more) return result(state, true);
    const prepared = await prepareNextAdmission(context, state);
    state = prepared.state;
    if (!state.pending) return result(state, prepared.more);
    state = await finishStage(context, state);
    return result(state, true);
  } finally {
    disposeGroupSessionCheckpoint(state);
  }
}
