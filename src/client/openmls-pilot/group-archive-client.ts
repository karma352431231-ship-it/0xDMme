import { openLinkedGroupArchive } from './group-link-history.ts';
import { AccountError, object } from '../../shared/account/index.ts';
import { eventHash } from '../../shared/devices/index.ts';
import { groupCanRead, groupEventHash } from '../../shared/groups/index.ts';
import { groupArchiveProof } from '../../shared/openmls-pilot/group-archive.ts';
import type {
  GroupArchiveProof,
  GroupArchiveScope,
} from '../../shared/openmls-pilot/group-archive.ts';
import { groupAudienceCut } from '../../shared/openmls-pilot/group-material.ts';
import { withArchiveSeed } from './archive-key-store.ts';
import type { Bytes } from './bindings.ts';
import { openPilotDevice } from './device-custody.ts';
import {
  loadGroupArchiveCheckpoint,
  persistGroupArchiveCheckpoint,
} from './group-archive-checkpoint.ts';
import type { PendingGroupArchive } from './group-archive-checkpoint.ts';
import {
  openGroupArchiveEpoch,
  prepareGroupArchiveEpoch,
} from './group-archive-epoch.ts';
import type { GroupArchiveEpoch } from './group-archive-epoch.ts';
import {
  readGroupArchiveParticipants,
  uploadGroupArchive,
} from './group-archive-transport.ts';
import { verifyGroupPublisher } from './group-publisher.ts';
import type { GroupSessionSyncInput } from './group-session-sync.ts';
import { eraseRecoveryMaterial } from './recovery.ts';
import { storedRecoveryMaterial } from './recovery-material-store.ts';

type ArchiveInput = GroupSessionSyncInput;
type ArchiveScope = ArchiveInput['local'] & { groupId: string };
interface ArchiveContext {
  input: ArchiveInput;
  scope: ArchiveScope;
  head: string;
}

function unavailable(): Error {
  return new Error('Protected group archive key is unavailable.');
}

async function contextFor(input: ArchiveInput): Promise<ArchiveContext> {
  return {
    input,
    scope: {
      accountId: input.local.accountId,
      deviceId: input.local.deviceId,
      groupId: input.group.groupId,
    },
    head: await groupEventHash(input.group),
  };
}

async function currentCut(context: ArchiveContext): Promise<string> {
  const { input, scope, head } = context;
  const accounts = input.group.members.map(({ accountId }) => accountId).sort();
  const directories: { accountId: string; head: string }[] = [];
  for (let offset = 0; offset < accounts.length; offset += 16) {
    directories.push(
      ...(await Promise.all(
        accounts.slice(offset, offset + 16).map(async (accountId) => {
          const directory = (await input.history(accountId)).at(-1);
          if (!directory || directory.accountId !== accountId)
            throw unavailable();
          return { accountId, head: await eventHash(directory) };
        }),
      )),
    );
  }
  return groupAudienceCut(
    { groupId: scope.groupId, head },
    input.group,
    directories,
  );
}

function isMissing(error: unknown) {
  return error instanceof AccountError && error.status === 404;
}

async function readGrant(
  context: ArchiveContext,
  id: string,
  deviceId: string | null,
) {
  const { input, scope, head } = context;
  try {
    return object(
      await input.request('group-pilot-archive-read', {
        groupId: scope.groupId,
        head,
        id,
        deviceId,
      }),
    );
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

async function verifyArchiveScope(
  context: ArchiveContext,
  id: string,
  proof: GroupArchiveProof,
) {
  const { input, scope } = context;
  const epoch = proof.manifest.scope;
  if (
    epoch.groupId !== scope.groupId ||
    epoch.id !== id ||
    !groupCanRead(input.group, scope.accountId, epoch.epoch)
  )
    throw unavailable();
  const previous = await input.groupAt(epoch.head);
  if (
    previous.groupId !== scope.groupId ||
    previous.epoch !== epoch.epoch ||
    (await groupEventHash(previous)) !== epoch.head ||
    !previous.members.some(({ accountId }) => accountId === epoch.publisher)
  )
    throw unavailable();
  return epoch;
}

async function openGrant(
  context: ArchiveContext,
  input: {
    id: string;
    deviceId: string | null;
    raw: Record<string, unknown>;
    seed: Bytes;
  },
): Promise<GroupArchiveEpoch> {
  const { runtime, history } = context.input;
  const { id, deviceId, raw, seed } = input;
  const proof = groupArchiveProof(raw['proof']);
  const scope = await verifyArchiveScope(context, id, proof);
  const publisherKey = await verifyGroupPublisher({
    runtime,
    device: { accountId: scope.publisher, deviceId: scope.device },
    history: await history(scope.publisher),
    access: raw['publisherAccess'],
  });
  if (raw['linkedGrant'])
    return openLinkedGroupArchive({
      runtime,
      local: context.input.local,
      events: await history(context.scope.accountId),
      seed,
      scope,
      proof,
      publisherKey,
      raw,
    });
  return openGroupArchiveEpoch({
    runtime,
    scope,
    proof,
    page: raw['page'],
    publisherKey,
    seed,
    recipient: { accountId: context.scope.accountId, deviceId },
  });
}

async function readEpoch(
  context: ArchiveContext,
  id: string,
): Promise<GroupArchiveEpoch | null> {
  const { input, scope } = context;
  const deviceGrant = await readGrant(context, id, scope.deviceId);
  if (deviceGrant)
    return withArchiveSeed(input.local, (seed) =>
      openGrant(context, {
        id,
        seed,
        deviceId: scope.deviceId,
        raw: deviceGrant,
      }),
    );
  const recovered = await storedRecoveryMaterial(input.local);
  if (!recovered) return null;
  try {
    const rootGrant = await readGrant(context, id, null);
    return rootGrant
      ? await openGrant(context, {
          id,
          seed: recovered.seed,
          deviceId: null,
          raw: rootGrant,
        })
      : null;
  } finally {
    // Keep the seed alive through asynchronous HPKE opening.
    eraseRecoveryMaterial(recovered);
  }
}

/** Open a historical archive only by the authorized device or independently recovered account key. */
export async function readGroupArchiveEpoch(
  input: ArchiveInput,
  id: string,
): Promise<GroupArchiveEpoch | null> {
  return readEpoch(await contextFor(input), id);
}

async function currentProof(context: ArchiveContext, cut: string) {
  const raw = await context.input.request('group-pilot-archive-current', {
    groupId: context.scope.groupId,
    head: context.head,
    cut,
  });
  return raw === null ? null : groupArchiveProof(raw);
}

async function prepareArchive(
  context: ArchiveContext,
  cut: string,
): Promise<PendingGroupArchive> {
  const { input, head, scope } = context;
  const material = await readGroupArchiveParticipants({
    runtime: input.runtime,
    request: input.request,
    group: input.group,
    history: input.history,
  });
  if (material.cut !== cut) throw unavailable();
  const publisher = await openPilotDevice(input.runtime, input.local);
  try {
    const prepared = await prepareGroupArchiveEpoch({
      runtime: input.runtime,
      group: input.group,
      participants: material.participants,
      publisher,
      scope: {
        groupId: scope.groupId,
        id: crypto.randomUUID(),
        head,
        cut,
        epoch: input.group.epoch,
        publisher: scope.accountId,
        device: scope.deviceId,
      },
    });
    return { proof: prepared.proof, pages: prepared.pages };
  } finally {
    publisher.free();
  }
}

function isCurrent(
  scope: GroupArchiveScope,
  context: ArchiveContext,
  cut: string,
): boolean {
  return (
    scope.groupId === context.scope.groupId &&
    scope.head === context.head &&
    scope.cut === cut &&
    scope.epoch === context.input.group.epoch
  );
}

async function finishCurrent(
  context: ArchiveContext,
  proof: GroupArchiveProof,
  cut: string,
  state: Awaited<ReturnType<typeof loadGroupArchiveCheckpoint>>,
) {
  const scope = proof.manifest.scope;
  if (!isCurrent(scope, context, cut)) throw unavailable();
  const epoch = await readEpoch(context, scope.id);
  if (!epoch || !isCurrent(epoch.scope, context, cut)) throw unavailable();
  if (state.pending)
    await persistGroupArchiveCheckpoint(context.scope, state, null);
  return epoch;
}

/** Keep initial and replacement epoch grants durable across lost upload responses. */
export async function ensureGroupArchiveEpoch(
  input: ArchiveInput,
): Promise<GroupArchiveEpoch> {
  const context = await contextFor(input);
  const cut = await currentCut(context);
  const state = await loadGroupArchiveCheckpoint(context.scope);
  const existing = await currentProof(context, cut);
  if (existing) return finishCurrent(context, existing, cut, state);
  if (
    !state.pending ||
    !isCurrent(state.pending.proof.manifest.scope, context, cut)
  ) {
    const pending = await prepareArchive(context, cut);
    if (!(await persistGroupArchiveCheckpoint(context.scope, state, pending)))
      throw new Error(
        'Protected group archive changed before saving. Try again.',
      );
  }
  const pending = state.pending!;
  try {
    await uploadGroupArchive(input.request, pending);
    return finishCurrent(context, pending.proof, cut, state);
  } catch (error) {
    if (
      !(error instanceof AccountError) ||
      error.code !== 'stale-send-material'
    )
      throw error;
    const accepted = await currentProof(context, cut);
    if (!accepted) {
      // A device became ready meanwhile; the next attempt includes its key.
      await persistGroupArchiveCheckpoint(context.scope, state, null);
      throw error;
    }
    return finishCurrent(context, accepted, cut, state);
  }
}
