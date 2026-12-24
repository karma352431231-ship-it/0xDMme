import { keys, object } from '../../shared/account/index.ts';
import { fingerprint } from '../../shared/devices/index.ts';
import { archiveDeviceId } from '../../shared/openmls-pilot/archive-access.ts';
import type { ArchiveDevice } from '../../shared/openmls-pilot/archive-access.ts';
import {
  groupApplicationMessageBytes,
  groupHistoryHasLive,
  groupHistoryCopyProof,
} from '../../shared/openmls-pilot/group-archive-message.ts';
import {
  commitChunkedDeviceCheckpoint,
  readChunkedDeviceCheckpoint,
} from './device-secret-store.ts';
import { groupMessageReceipt } from './group-session-checkpoint.ts';
import type {
  GroupMessageReceipt,
  PendingGroupMessage,
} from './group-session-checkpoint.ts';

type MessageScope = ArchiveDevice & { groupId: string };
export interface GroupMessageCheckpoint {
  revision: number;
  pending: PendingGroupMessage | null;
  accepted?: GroupMessageReceipt | null;
}

const maximum = groupApplicationMessageBytes + 128 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const slot = (scope: MessageScope) =>
  `openmls-group-archive-message-v1:${archiveDeviceId(scope)}:${scope.groupId}`;

function decodeMessage(
  scope: MessageScope,
  raw: unknown,
  bytes: Uint8Array<ArrayBuffer>,
): PendingGroupMessage {
  const data = object(raw);
  keys(data, ['head', 'proof']);
  const proof = groupHistoryCopyProof(data['proof']);
  const message = proof.manifest.scope;
  if (
    groupHistoryHasLive(proof.manifest) ||
    message.groupId !== scope.groupId ||
    message.sender !== scope.accountId ||
    message.device !== scope.deviceId ||
    bytes.length !== proof.manifest.ciphertext.bytes
  )
    throw new Error('Protected group message checkpoint differs.');
  return { kind: 'message', head: fingerprint(data['head']), proof, bytes };
}

function decodeMessageCheckpoint(
  scope: MessageScope,
  revision: number,
  metadata: Uint8Array<ArrayBuffer>,
  bytes: Uint8Array<ArrayBuffer>,
): GroupMessageCheckpoint {
  if (!metadata.length && !bytes.length)
    return { revision: revision, pending: null, accepted: null };
  const header = object(JSON.parse(decoder.decode(metadata)));
  if (!Object.hasOwn(header, 'pending'))
    return {
      revision: revision,
      pending: decodeMessage(scope, header, bytes),
      accepted: null,
    };
  keys(header, ['pending', 'accepted']);
  const accepted = groupMessageReceipt(header['accepted']);
  if (header['pending'] === null) {
    if (bytes.length)
      throw new Error('Protected group message checkpoint differs.');
    return { revision: revision, pending: null, accepted };
  }
  return {
    revision: revision,
    pending: decodeMessage(scope, header['pending'], bytes),
    accepted,
  };
}

export async function loadGroupMessageCheckpoint(
  scope: MessageScope,
): Promise<GroupMessageCheckpoint> {
  const record = await readChunkedDeviceCheckpoint({
    slot: slot(scope),
    maximum,
  });
  if (!record) return { revision: 0, pending: null };
  try {
    if (record.parts.length !== 2)
      throw new Error('Protected group message checkpoint differs.');
    const metadata = record.parts[0]!;
    const bytes = record.parts[1]!;
    return decodeMessageCheckpoint(scope, record.revision, metadata, bytes);
  } catch (error) {
    for (const bytes of record.parts) bytes.fill(0);
    throw error;
  } finally {
    record.parts[0]?.fill(0);
  }
}

export async function persistGroupMessageCheckpoint(
  scope: MessageScope,
  state: GroupMessageCheckpoint,
  pending: PendingGroupMessage | null,
  receipt?: GroupMessageReceipt,
): Promise<void> {
  const accepted = receipt ?? state.accepted ?? null;
  const metadata = encoder.encode(
    JSON.stringify({
      pending: pending ? { head: pending.head, proof: pending.proof } : null,
      accepted,
    }),
  );
  try {
    if (
      !(await commitChunkedDeviceCheckpoint({
        slot: slot(scope),
        maximum,
        expected: state.revision,
        parts: [metadata, pending?.bytes ?? new Uint8Array()],
      }))
    )
      throw new Error(
        'Protected group message changed before saving. Try again.',
      );
    state.pending?.bytes.fill(0);
    state.pending = pending;
    state.accepted = accepted;
    state.revision++;
  } finally {
    metadata.fill(0);
  }
}
