import {
  AccountError,
  keys,
  object,
  uuid,
} from '../../shared/account/index.ts';
import { canonical, digest } from '../../shared/devices/index.ts';
import { groupEventHash } from '../../shared/groups/index.ts';
import {
  groupHistoryHasLive,
  groupHistoryHeader,
} from '../../shared/openmls-pilot/group-archive-message.ts';
import type {
  GroupHistoryHeader,
  GroupHistoryCopyManifest,
} from '../../shared/openmls-pilot/group-archive-message.ts';
import { integer } from '../../shared/vault/index.ts';
import type { ProtectedGroupIndexRecord } from '../../shared/openmls-pilot/group-index.ts';
import { readGroupArchiveEpoch } from './group-archive-client.ts';
import type { GroupArchiveEpoch } from './group-archive-epoch.ts';
import {
  openGroupHistoryCopy,
  openLiveGroupHistoryCopy,
} from './group-archive-message.ts';
import type { Bytes } from './bindings.ts';
import { readGroupHistoryCopy } from './group-history-transport.ts';
import { verifyGroupPublisher } from './group-publisher.ts';
import {
  captureGroupSessionState,
  disposeGroupSessionCheckpoint,
  loadGroupSessionCheckpoint,
  persistGroupSessionCheckpoint,
  restoreGroupSessionState,
} from './group-session-checkpoint.ts';
import type { GroupSessionCheckpoint } from './group-session-checkpoint.ts';
import type { GroupSessionSyncInput } from './group-session-sync.ts';

interface HistoryEntry {
  id: string;
  sequence: number;
  sender: string;
  removed: boolean;
  index?: ProtectedGroupIndexRecord;
}
export interface ProtectedGroupText {
  id: string;
  sequence: number;
  sender: string;
  text: string | null;
  epoch: number | null;
  hash: string | null;
  removed: boolean;
  live: boolean;
  header?: GroupHistoryHeader;
}
interface HistoryContext {
  input: GroupSessionSyncInput;
  head: string;
  epochs: Map<string, Promise<GroupArchiveEpoch | null>>;
  state: GroupSessionCheckpoint;
}

function historyPage(raw: unknown) {
  const data = object(raw);
  keys(data, ['items', 'next']);
  if (!Array.isArray(data['items']) || data['items'].length > 16)
    throw new Error('Protected group history page differs.');
  let previous = Number.MAX_SAFE_INTEGER;
  const entries: HistoryEntry[] = data['items'].map((value) => {
    const row = object(value);
    keys(row, ['id', 'sequence', 'sender', 'removed']);
    const sequence = integer(row['sequence'], Number.MAX_SAFE_INTEGER);
    if (
      typeof row['removed'] !== 'boolean' ||
      !sequence ||
      sequence >= previous
    )
      throw new Error('Protected group history entry differs.');
    previous = sequence;
    return {
      id: uuid(row['id']),
      sequence,
      sender: uuid(row['sender']),
      removed: row['removed'],
    };
  });
  const next =
    data['next'] === null
      ? null
      : integer(data['next'], Number.MAX_SAFE_INTEGER);
  if (next !== null && (!entries.length || next !== previous))
    throw new Error('Protected group history cursor differs.');
  return { entries, next };
}

async function senderKey(
  context: HistoryContext,
  entry: HistoryEntry,
  manifest: GroupHistoryCopyManifest,
) {
  const { input, head } = context;
  const scope = manifest.scope;
  if (scope.sender !== entry.sender || scope.id !== entry.id)
    throw new Error('Protected group history sender differs.');
  return verifyGroupPublisher({
    runtime: input.runtime,
    device: { accountId: scope.sender, deviceId: scope.device },
    access: await input.request('group-pilot-archive-history-authority', {
      groupId: input.group.groupId,
      head,
      id: entry.id,
    }),
    history: await input.history(scope.sender),
  });
}

function archiveEpoch(context: HistoryContext, id: string) {
  let epoch = context.epochs.get(id);
  if (!epoch) {
    epoch = readGroupArchiveEpoch(context.input, id);
    context.epochs.set(id, epoch);
  }
  return epoch;
}

async function openLive(
  context: HistoryContext,
  input: {
    copy: Awaited<ReturnType<typeof readGroupHistoryCopy>>;
    epoch: GroupArchiveEpoch;
    key: Bytes;
    text: string;
  },
): Promise<boolean> {
  const { state } = context;
  const { copy, epoch, key, text } = input;
  const { manifest } = copy.proof;
  const session = state.session;
  if (
    state.pending ||
    !groupHistoryHasLive(manifest) ||
    !session?.stage ||
    session.stage.id !== manifest.live.stage ||
    ownHistoryCopy(manifest, context.input.local)
  )
    return false;
  const { runtime, local } = context.input;
  const device = restoreGroupSessionState(runtime, local, session);
  try {
    let opened: string;
    try {
      opened = await openLiveGroupHistoryCopy({
        runtime,
        epoch: epoch.scope,
        ...copy,
        senderKey: key,
        device,
      });
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      // The independently signed and decrypted archive is already authenticated.
      // Keep the previous ratchet when this live packet cannot advance it.
      return false;
    }
    if (opened !== text)
      throw new Error('Protected group live and archive contents differ.');
    const snapshot = captureGroupSessionState(runtime, device, session.roster);
    session.snapshot.fill(0);
    session.snapshot = snapshot;
    return true;
  } finally {
    device.free();
  }
}

function indexHeader(index: ProtectedGroupIndexRecord) {
  return {
    kind: index.kind,
    ...(index.relation ? { relation: index.relation } : {}),
    ...(index.attachments ? { attachments: index.attachments } : {}),
    ...(index.viewOnce ? { viewOnce: index.viewOnce } : {}),
  };
}

/** OpenMLS never opens a device's own packet; another account may share the
 * device ID, so the account decides too. */
function ownHistoryCopy(
  manifest: GroupHistoryCopyManifest,
  local: { accountId: string; deviceId: string },
) {
  return (
    manifest.scope.sender === local.accountId &&
    manifest.scope.device === local.deviceId
  );
}

function verifyMessageIndex(
  entry: HistoryEntry,
  manifest: GroupHistoryCopyManifest,
  hash: string,
  epoch: GroupArchiveEpoch,
) {
  const index = entry.index;
  if (!index) return;
  const header = groupHistoryHeader(manifest);
  const expected = indexHeader(index);
  if (
    !header ||
    canonical(header) !== canonical(expected) ||
    index.proofHash !== hash ||
    index.archiveId !== manifest.scope.archiveId ||
    index.deviceId !== manifest.scope.device ||
    index.epoch !== epoch.scope.epoch ||
    index.head !== epoch.scope.head
  )
    throw new Error(
      'Protected group message index differs from its signed content.',
    );
}

async function readEntry(
  context: HistoryContext,
  entry: HistoryEntry,
): Promise<ProtectedGroupText> {
  const { input, head, state } = context;
  const base = {
    id: entry.id,
    sequence: entry.sequence,
    sender: entry.sender,
    removed: entry.removed,
    text: null,
    epoch: null,
    hash: null,
    live: false,
  };
  if (entry.removed) return base;
  let key: Bytes | undefined;
  const copy = await readGroupHistoryCopy({
    runtime: input.runtime,
    request: input.request,
    scope: { groupId: input.group.groupId, head, id: entry.id },
    sender: async (manifest) =>
      (key = await senderKey(context, entry, manifest)),
  });
  const manifest = copy.proof.manifest;
  const epoch = await archiveEpoch(context, manifest.scope.archiveId);
  if (!epoch) return base;
  const hash = await digest(canonical(manifest));
  verifyMessageIndex(entry, manifest, hash, epoch);
  const group = await input.groupAt(epoch.scope.head);
  if (
    !group.members.some(({ accountId }) => accountId === manifest.scope.sender)
  )
    throw new AccountError(
      403,
      'Protected history sender was not a group member.',
    );
  const text = await openGroupHistoryCopy({
    runtime: input.runtime,
    epoch,
    ...copy,
    senderKey: key!,
  });
  const live =
    entry.sequence > state.receivedThrough &&
    (await openLive(context, { copy, epoch, key: key!, text }));
  const header = groupHistoryHeader(manifest);
  return {
    ...base,
    text,
    epoch: epoch.scope.epoch,
    hash,
    live,
    ...(header ? { header } : {}),
  };
}

async function readEntries(
  input: GroupSessionSyncInput,
  entries: readonly HistoryEntry[],
) {
  const scope = { ...input.local, groupId: input.group.groupId };
  const head = await groupEventHash(input.group);
  const state = await loadGroupSessionCheckpoint(scope);
  try {
    const context = {
      input,
      head,
      epochs: new Map<string, Promise<GroupArchiveEpoch | null>>(),
      state,
    };
    const before = state.receivedThrough;
    const items: ProtectedGroupText[] = [];
    for (const entry of [...entries].sort((a, b) => a.sequence - b.sequence)) {
      items.push(await readEntry(context, entry));
      if (!state.pending)
        state.receivedThrough = Math.max(state.receivedThrough, entry.sequence);
    }
    if (state.receivedThrough !== before)
      await persistGroupSessionCheckpoint(scope, state);
    return items;
  } finally {
    disposeGroupSessionCheckpoint(state);
  }
}

/** Reads use the independently authenticated archive and advance a matching live MLS session when available. */
export async function readProtectedGroupText(
  input: GroupSessionSyncInput & { before: number | null },
) {
  const head = await groupEventHash(input.group);
  const page = historyPage(
    await input.request('group-pilot-archive-history-list', {
      groupId: input.group.groupId,
      head,
      before: input.before,
    }),
  );
  return { items: await readEntries(input, page.entries), next: page.next };
}

/** The standard group message index points at the independently authenticated protected copy. */
export async function readIndexedProtectedGroupText(
  input: GroupSessionSyncInput,
  packets: readonly ProtectedGroupIndexRecord[],
) {
  const entries = packets.map((index) => ({
    id: index.id,
    sequence: index.protectedSequence,
    sender: index.sender,
    removed: false,
    index,
  }));
  return new Map(
    (await readEntries(input, entries)).map((item) => [item.id, item]),
  );
}
