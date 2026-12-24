import { keys, object } from '../../shared/account/index.ts';
import { archiveDeviceId } from '../../shared/openmls-pilot/archive-access.ts';
import type { ArchiveDevice } from '../../shared/openmls-pilot/archive-access.ts';
import {
  groupArchivePage,
  groupArchiveProof,
} from '../../shared/openmls-pilot/group-archive.ts';
import type {
  GroupArchivePage,
  GroupArchiveProof,
} from '../../shared/openmls-pilot/group-archive.ts';
import {
  commitChunkedDeviceCheckpoint,
  readChunkedDeviceCheckpoint,
} from './device-secret-store.ts';

export interface PendingGroupArchive {
  proof: GroupArchiveProof;
  pages: GroupArchivePage[];
}
interface ArchiveCheckpoint {
  revision: number;
  pending: PendingGroupArchive | null;
}
type ArchiveCheckpointScope = ArchiveDevice & { groupId: string };
const maximum = 32 * 1024 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const slot = (scope: ArchiveCheckpointScope) =>
  `openmls-group-archive-pending-v1:${archiveDeviceId(scope)}:${scope.groupId}`;

function pendingArchive(
  raw: unknown,
  scope: ArchiveCheckpointScope,
): PendingGroupArchive {
  const data = object(raw);
  keys(data, ['proof', 'pages']);
  const proof = groupArchiveProof(data['proof']);
  const { groupId, publisher, device } = proof.manifest.scope;
  if (
    groupId !== scope.groupId ||
    publisher !== scope.accountId ||
    device !== scope.deviceId ||
    !Array.isArray(data['pages']) ||
    data['pages'].length !== proof.manifest.pages.length
  )
    throw new Error('Protected group archive checkpoint differs.');
  return { proof, pages: data['pages'].map(groupArchivePage) };
}

export async function loadGroupArchiveCheckpoint(
  scope: ArchiveCheckpointScope,
): Promise<ArchiveCheckpoint> {
  const record = await readChunkedDeviceCheckpoint({
    slot: slot(scope),
    maximum,
  });
  if (!record) return { revision: 0, pending: null };
  try {
    if (record.parts.length !== 1)
      throw new Error('Protected group archive checkpoint differs.');
    const bytes = record.parts[0]!;
    return {
      revision: record.revision,
      pending: bytes.length
        ? pendingArchive(JSON.parse(decoder.decode(bytes)), scope)
        : null,
    };
  } finally {
    for (const part of record.parts) part.fill(0);
  }
}

/** Preserve the exact signed grants before making an archive reservation visible. */
export async function persistGroupArchiveCheckpoint(
  scope: ArchiveCheckpointScope,
  state: ArchiveCheckpoint,
  pending: PendingGroupArchive | null,
): Promise<boolean> {
  const bytes = pending
    ? encoder.encode(JSON.stringify(pending))
    : new Uint8Array();
  try {
    const committed = await commitChunkedDeviceCheckpoint({
      slot: slot(scope),
      maximum,
      expected: state.revision,
      parts: [bytes],
    });
    if (committed) {
      state.revision++;
      state.pending = pending;
    }
    return committed;
  } finally {
    bytes.fill(0);
  }
}
