import {
  base64,
  encode,
  keys,
  object,
  uuid,
} from '../../shared/account/index.ts';
import { fingerprint } from '../../shared/devices/index.ts';
import { archiveDeviceId } from '../../shared/openmls-pilot/archive-access.ts';
import type { ArchiveDevice } from '../../shared/openmls-pilot/archive-access.ts';
import { protectedManifest } from '../../shared/openmls-pilot/protected-delivery.ts';
import type { Bytes, OpenMlsBindings, OpenMlsDevice } from './bindings.ts';
import {
  commitDeviceCheckpoint,
  readDeviceCheckpoint,
} from './device-secret-store.ts';
import { openingRoster, resumeLiveConversation } from './live-delivery.ts';
import type { LiveConversationSession, OpeningPin } from './live-delivery.ts';
import { memberIdentity } from './member-identity.ts';

interface ThreadScope extends ArchiveDevice {
  peer: string;
}
export interface PendingPublication {
  id: string;
  hash: string;
  wire: string;
}
interface GroupCheckpoint {
  opening: OpeningPin;
  groupId: string;
  snapshot: Bytes;
}
export interface ThreadCheckpoint {
  revision: number;
  group: GroupCheckpoint | null;
  pending: PendingPublication | null;
  accepted: { id: string; hash: string } | null;
  receivedThrough: string;
}
const limits = { minimum: 5, maximum: 5 * 1024 * 1024 };
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

const slot = (scope: ThreadScope) =>
  `openmls-thread-v1:${archiveDeviceId(scope)}:${scope.peer}`;

function openingPin(value: unknown): OpeningPin {
  const fields = object(value);
  keys(fields, ['manifest', 'hash']);
  const manifest = protectedManifest(fields['manifest']);
  if (manifest.version !== 2)
    throw new Error('OpenMLS checkpoint opening is invalid.');
  return { manifest, hash: fingerprint(fields['hash']) };
}

function pendingPublication(value: unknown): PendingPublication | null {
  if (value === null) return null;
  const pending = object(value);
  keys(pending, ['id', 'hash', 'wire']);
  const wire = pending['wire'];
  if (typeof wire !== 'string' || !wire || wire.length > 1_350_000)
    throw new Error('OpenMLS pending publication is invalid.');
  return { id: uuid(pending['id']), hash: fingerprint(pending['hash']), wire };
}

function decodeCheckpoint(revision: number, bytes: Bytes): ThreadCheckpoint {
  const size = new DataView(bytes.buffer, bytes.byteOffset).getUint32(0);
  if (!size || size > bytes.length - 4)
    throw new Error('OpenMLS checkpoint is invalid.');
  const fields = object(
    JSON.parse(decoder.decode(bytes.subarray(4, 4 + size))) as unknown,
  );
  keys(fields, ['group', 'pending', 'accepted', 'receivedThrough']);
  const position = fields['receivedThrough'];
  if (typeof position !== 'string' || !/^\d{1,19}$/u.test(position))
    throw new Error('OpenMLS checkpoint receipt position is invalid.');
  return {
    revision,
    receivedThrough: position,
    pending: pendingPublication(fields['pending']),
    accepted: acceptedReceipt(fields['accepted']),
    group: decodeGroup(fields['group'], bytes.subarray(4 + size)),
  };
}

function acceptedReceipt(value: unknown): ThreadCheckpoint['accepted'] {
  if (value === null) return null;
  const fields = object(value);
  keys(fields, ['id', 'hash']);
  return { id: uuid(fields['id']), hash: fingerprint(fields['hash']) };
}

function decodeGroup(value: unknown, snapshot: Bytes): GroupCheckpoint | null {
  if (value === null) {
    if (snapshot.length) throw new Error('Unexpected OpenMLS group snapshot.');
    return null;
  }
  const details = object(value);
  keys(details, ['opening', 'groupId']);
  return {
    opening: openingPin(details['opening']),
    groupId: encode(base64(details['groupId'], 16)),
    snapshot: snapshot.slice(),
  };
}

export async function loadThreadCheckpoint(
  scope: ThreadScope,
): Promise<ThreadCheckpoint> {
  const stored = await readDeviceCheckpoint(slot(scope), limits);
  if (!stored)
    return {
      revision: 0,
      group: null,
      pending: null,
      accepted: null,
      receivedThrough: '0',
    };
  try {
    return decodeCheckpoint(stored.revision, stored.bytes);
  } finally {
    stored.bytes.fill(0);
  }
}

export async function persistThreadCheckpoint(
  scope: ThreadScope,
  state: ThreadCheckpoint,
): Promise<void> {
  const { group, pending, accepted, receivedThrough, revision } = state;
  const header = encoder.encode(
    JSON.stringify({
      group: group ? { opening: group.opening, groupId: group.groupId } : null,
      pending,
      accepted,
      receivedThrough,
    }),
  );
  const bytes = new Uint8Array(
    4 + header.length + (group?.snapshot.length ?? 0),
  );
  try {
    new DataView(bytes.buffer).setUint32(0, header.length);
    bytes.set(header, 4);
    if (group) bytes.set(group.snapshot, 4 + header.length);
    if (
      !(await commitDeviceCheckpoint({
        slot: slot(scope),
        expected: revision,
        bytes,
        limits,
      }))
    )
      throw new Error('OpenMLS conversation changed before saving. Try again.');
    state.revision++;
  } finally {
    header.fill(0);
    bytes.fill(0);
  }
}

export function captureThreadGroup(input: {
  runtime: OpenMlsBindings;
  live: LiveConversationSession;
  device: OpenMlsDevice;
}): GroupCheckpoint {
  const { runtime, live, device } = input;
  if (!device.export_conversation_for_sealing)
    throw new Error('Installed OpenMLS group persistence is unavailable.');
  const opening = live.openingForCheckpoint();
  const roster = openingRoster(runtime, opening.manifest);
  try {
    return {
      opening,
      groupId: encode(device.session_id()),
      snapshot: device.export_conversation_for_sealing(roster),
    };
  } finally {
    roster.free();
  }
}

export async function restoreThreadGroup(input: {
  runtime: OpenMlsBindings;
  local: ArchiveDevice;
  group: GroupCheckpoint;
}): Promise<{ live: LiveConversationSession; device: OpenMlsDevice }> {
  const { runtime, local, group } = input;
  if (!runtime.DirectDevice.restore_conversation)
    throw new Error('Installed OpenMLS group persistence is unavailable.');
  const roster = openingRoster(runtime, group.opening.manifest);
  try {
    const device = runtime.DirectDevice.restore_conversation(
      memberIdentity(local),
      base64(group.groupId, 16),
      group.snapshot,
      roster,
    );
    try {
      return {
        device,
        live: await resumeLiveConversation({
          runtime,
          device,
          local,
          opening: group.opening,
        }),
      };
    } catch (error: unknown) {
      device.free();
      throw error;
    }
  } finally {
    roster.free();
  }
}
