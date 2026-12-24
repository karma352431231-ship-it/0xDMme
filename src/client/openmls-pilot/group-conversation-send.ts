import { AccountError } from '../../shared/account/index.ts';
import { canonical, digest } from '../../shared/devices/index.ts';
import { groupEventHash } from '../../shared/groups/index.ts';
import {
  groupHistoryCopyProof,
  groupHistoryHasLive,
} from '../../shared/openmls-pilot/group-archive-message.ts';
import type { GroupHistoryHeader } from '../../shared/openmls-pilot/group-archive-message.ts';
import type { GroupArchiveEpoch } from './group-archive-epoch.ts';
import { ensureGroupArchiveEpoch } from './group-archive-client.ts';
import { prepareGroupHistoryCopy } from './group-archive-message.ts';
import { openPilotDevice } from './device-custody.ts';
import { uploadGroupHistoryCopy } from './group-history-transport.ts';
import {
  loadGroupMessageCheckpoint,
  persistGroupMessageCheckpoint,
} from './group-message-checkpoint.ts';
import type { GroupMessageCheckpoint } from './group-message-checkpoint.ts';
import {
  captureGroupSessionState,
  disposeGroupSessionCheckpoint,
  loadGroupSessionCheckpoint,
  persistGroupSessionCheckpoint,
  restoreGroupSessionState,
} from './group-session-checkpoint.ts';
import type {
  GroupSessionCheckpoint,
  GroupMessageReceipt,
  PendingGroupMessage,
} from './group-session-checkpoint.ts';
import type { GroupSessionSyncInput } from './group-session-sync.ts';

type LocalScope = GroupSessionSyncInput['local'] & { groupId: string };
interface SendContext {
  input: GroupSessionSyncInput;
  scope: LocalScope;
  head: string;
  id: string;
  text: string;
  header?: GroupHistoryHeader;
}
interface SendState {
  group: GroupSessionCheckpoint;
  archive: GroupMessageCheckpoint;
}

function checkPendingId(pending: PendingGroupMessage, id: string) {
  if (pending.proof.manifest.scope.id !== id)
    throw new Error(
      'A different protected group message is awaiting confirmation.',
    );
}

function livePending(state: SendState) {
  return state.group.pending?.kind === 'message' ? state.group.pending : null;
}

function pendingMessage(state: SendState) {
  const live = livePending(state);
  if (live && state.archive.pending)
    throw new Error('Protected group publication must be reconciled.');
  return live ?? state.archive.pending;
}

async function acceptedCopy(
  context: SendContext,
  pending: PendingGroupMessage,
): Promise<boolean> {
  try {
    const raw = await context.input.request(
      'group-pilot-archive-history-manifest',
      {
        groupId: context.scope.groupId,
        head: context.head,
        id: context.id,
      },
    );
    const proof = groupHistoryCopyProof(raw);
    if (canonical(proof) !== canonical(pending.proof))
      throw new Error('A different group message proof already uses this ID.');
    return true;
  } catch (error) {
    if (error instanceof AccountError && error.status === 404) return false;
    throw error;
  }
}

async function cancelUnaccepted(
  context: SendContext,
  pending: PendingGroupMessage,
): Promise<boolean> {
  if (await acceptedCopy(context, pending)) return true;
  try {
    await context.input.request('group-pilot-archive-history-cancel', {
      groupId: context.scope.groupId,
      head: context.head,
      id: context.id,
    });
    return false;
  } catch (error) {
    if (error instanceof AccountError && error.status === 404) return false;
    if (
      error instanceof AccountError &&
      error.status === 409 &&
      (await acceptedCopy(context, pending))
    )
      return true;
    throw error;
  }
}

async function publishCopy(context: SendContext, pending: PendingGroupMessage) {
  try {
    await uploadGroupHistoryCopy({
      request: context.input.request,
      head: context.head,
      proof: pending.proof,
      bytes: pending.bytes,
    });
    return true;
  } catch (error) {
    if (
      !(error instanceof AccountError) ||
      error.code !== 'stale-send-material'
    )
      throw error;
    return cancelUnaccepted(context, pending);
  }
}

async function clearCopy(
  context: SendContext,
  state: SendState,
  pending: PendingGroupMessage,
  receipt?: GroupMessageReceipt,
) {
  if (livePending(state)) {
    const old = state.group.pending;
    const previousReceipt = state.group.accepted;
    state.group.pending = null;
    if (receipt) state.group.accepted = receipt;
    try {
      await persistGroupSessionCheckpoint(context.scope, state.group);
    } catch (error) {
      state.group.pending = old;
      state.group.accepted = previousReceipt ?? null;
      throw error;
    }
    pending.bytes.fill(0);
    return;
  }
  await persistGroupMessageCheckpoint(
    context.scope,
    state.archive,
    null,
    receipt,
  );
}

function definitiveRejection(error: unknown): error is AccountError {
  return (
    error instanceof AccountError && [400, 403, 413].includes(error.status)
  );
}

async function resolvePublication(
  context: SendContext,
  state: SendState,
  pending: PendingGroupMessage,
): Promise<boolean> {
  try {
    return await publishCopy(context, pending);
  } catch (error) {
    if (!definitiveRejection(error)) throw error;
    if (await cancelUnaccepted(context, pending)) return true;
    await clearCopy(context, state, pending);
    throw error;
  }
}

async function finishCopy(
  context: SendContext,
  state: SendState,
  pending: PendingGroupMessage,
) {
  checkPendingId(pending, context.id);
  const accepted = await resolvePublication(context, state, pending);
  const receipt = accepted
    ? {
        id: context.id,
        hash: await digest(canonical(pending.proof.manifest)),
        live: groupHistoryHasLive(pending.proof.manifest),
      }
    : undefined;
  await clearCopy(context, state, pending, receipt);
  return receipt ?? null;
}

function historyScope(context: SendContext, epoch: GroupArchiveEpoch) {
  return {
    groupId: context.scope.groupId,
    archiveId: epoch.scope.id,
    id: context.id,
    sender: context.scope.accountId,
    device: context.scope.deviceId,
  };
}

async function prepareArchivedMessage(
  context: SendContext,
  state: SendState,
  epoch: GroupArchiveEpoch,
) {
  const { input, text, head } = context;
  const device = await openPilotDevice(input.runtime, input.local);
  try {
    const copy = await prepareGroupHistoryCopy({
      epoch,
      scope: historyScope(context, epoch),
      sender: device,
      text,
      ...(context.header ? { header: context.header } : {}),
    });
    await persistGroupMessageCheckpoint(context.scope, state.archive, {
      kind: 'message',
      head,
      ...copy,
    });
  } finally {
    device.free();
  }
}

function canSendLive(state: SendState, epoch: GroupArchiveEpoch): boolean {
  const stage = state.group.session?.stage;
  return (
    !state.group.pending &&
    stage?.manifest.cut === epoch.scope.cut &&
    stage.manifest.head === epoch.scope.head
  );
}

async function prepareLiveMessage(
  context: SendContext,
  state: SendState,
  epoch: GroupArchiveEpoch,
) {
  const { input, text, head } = context;
  const session = state.group.session;
  if (!session?.stage)
    throw new Error('Protected live group session unavailable.');
  const device = restoreGroupSessionState(input.runtime, input.local, session);
  let snapshot: Uint8Array<ArrayBuffer> | undefined;
  let pending: PendingGroupMessage | undefined;
  try {
    const copy = await prepareGroupHistoryCopy({
      epoch,
      scope: historyScope(context, epoch),
      sender: device,
      text,
      ...(context.header ? { header: context.header } : {}),
      live: { stage: session.stage.id, mlsId: session.mlsId },
    });
    pending = { kind: 'message', head, ...copy };
    snapshot = captureGroupSessionState(input.runtime, device, session.roster);
    const next: GroupSessionCheckpoint = {
      ...state.group,
      session: { ...session, snapshot },
      pending,
    };
    await persistGroupSessionCheckpoint(context.scope, next);
    session.snapshot.fill(0);
    state.group = next;
    snapshot = undefined;
    pending = undefined;
  } finally {
    snapshot?.fill(0);
    pending?.bytes.fill(0);
    device.free();
  }
}

async function loadState(scope: LocalScope): Promise<SendState> {
  const group = await loadGroupSessionCheckpoint(scope);
  try {
    return { group, archive: await loadGroupMessageCheckpoint(scope) };
  } catch (error) {
    disposeGroupSessionCheckpoint(group);
    throw error;
  }
}

function acceptedReceipt(
  state: SendState,
  id: string,
): GroupMessageReceipt | null {
  return (
    [state.group.accepted, state.archive.accepted].find(
      (receipt) => receipt?.id === id,
    ) ?? null
  );
}

async function publishNewCopy(
  context: SendContext,
  state: SendState,
  epoch: GroupArchiveEpoch,
  allowLive: boolean,
) {
  if (allowLive && canSendLive(state, epoch)) {
    await prepareLiveMessage(context, state, epoch);
    const result = await finishCopy(context, state, livePending(state)!);
    if (result) return result;
  }
  await prepareArchivedMessage(context, state, epoch);
  const result = await finishCopy(context, state, state.archive.pending!);
  if (!result)
    throw new Error(
      'Protected group audience changed before sending. Try again.',
    );
  return result;
}

/** Persist a live or archive-only publication before uploading any signed bytes. */
export async function sendProtectedGroupText(
  input: GroupSessionSyncInput & {
    id: string;
    text: string;
    header?: GroupHistoryHeader;
    prepare?: (
      epoch: GroupArchiveEpoch,
    ) => Promise<Pick<SendContext, 'text' | 'header'>>;
  },
) {
  const scope = {
    accountId: input.local.accountId,
    deviceId: input.local.deviceId,
    groupId: input.group.groupId,
  };
  const context: SendContext = {
    input,
    scope,
    head: await groupEventHash(input.group),
    id: input.id,
    text: input.text,
    ...(input.header ? { header: input.header } : {}),
  };
  const state = await loadState(scope);
  try {
    const saved = acceptedReceipt(state, context.id);
    if (saved) return saved;
    const previous = pendingMessage(state);
    if (previous) {
      const result = await finishCopy(context, state, previous);
      if (result) return result;
    }
    const epoch = await ensureGroupArchiveEpoch(input);
    if (input.prepare) Object.assign(context, await input.prepare(epoch));
    return await publishNewCopy(context, state, epoch, !previous);
  } finally {
    disposeGroupSessionCheckpoint(state.group);
    state.archive.pending?.bytes.fill(0);
  }
}
