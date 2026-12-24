import {
  AccountError,
  base64,
  encode,
  object,
} from '../../shared/account/index.ts';
import {
  partLimit,
  verifyAttachmentPart,
} from '../../shared/attachments/index.ts';
import type { AttachmentRef } from '../../shared/attachments/index.ts';
import {
  groupHistoryCopyProof,
  groupHistoryCopyStatement,
} from '../../shared/openmls-pilot/group-archive-message.ts';
import type {
  GroupHistoryCopyManifest,
  GroupHistoryCopyProof,
} from '../../shared/openmls-pilot/group-archive-message.ts';
import { pilotSignatureBytes } from '../../shared/openmls-pilot/index.ts';
import type { GroupMlsScope } from '../../shared/openmls-pilot/group-material.ts';
import { bytesHash, integer } from '../../shared/vault/index.ts';
import type { Bytes, OpenMlsBindings } from './bindings.ts';
import type { GroupArchivePort } from './group-archive-transport.ts';
import { protectedObjectPart } from './object-reference.ts';

type HistoryScope = GroupMlsScope & { id: string };
const unavailable = () =>
  new AccountError(409, 'Protected group history transfer differs.');

export async function uploadGroupHistoryCopy(input: {
  request: GroupArchivePort;
  head: string;
  proof: GroupHistoryCopyProof;
  bytes: Bytes;
}) {
  const { request, proof, bytes } = input;
  const { groupId, id } = proof.manifest.scope;
  const scope = { groupId, head: input.head, id };
  const ref = proof.manifest.ciphertext;
  if (bytes.length !== ref.bytes || (await bytesHash(bytes)) !== ref.hash)
    throw unavailable();
  const reserved = object(
    await request('group-pilot-archive-history-reserve', {
      groupId,
      head: input.head,
      proof,
    }),
  );
  if (
    reserved['id'] !== id ||
    typeof reserved['ready'] !== 'boolean' ||
    !Array.isArray(reserved['parts'])
  )
    throw unavailable();
  if (!reserved['ready'])
    await uploadHistoryParts(request, {
      scope,
      ref,
      bytes,
      received: reserved['parts'],
    });
  const result = object(
    await request('group-pilot-archive-history-confirm', scope),
  );
  if (result['id'] !== id || result['ready'] !== true) throw unavailable();
}

async function uploadHistoryParts(
  request: GroupArchivePort,
  input: {
    scope: HistoryScope;
    ref: AttachmentRef;
    bytes: Bytes;
    received: unknown[];
  },
) {
  const { scope, ref, bytes } = input;
  const received = new Set(
    input.received.map((position) => integer(position, ref.parts.length - 1)),
  );
  for (const [position, part] of ref.parts.entries()) {
    if (received.has(position)) continue;
    const receipt = object(
      await request('group-pilot-archive-history-put', {
        ...scope,
        position,
        payload: encode(protectedObjectPart(bytes, position)),
      }),
    );
    if (receipt['position'] !== position || receipt['hash'] !== part.hash)
      throw unavailable();
  }
}

export async function readGroupHistoryCopy(input: {
  request: GroupArchivePort;
  scope: HistoryScope;
  runtime: OpenMlsBindings;
  sender: (manifest: GroupHistoryCopyManifest) => Promise<Bytes>;
}) {
  const { request, scope, runtime, sender } = input;
  const proof = groupHistoryCopyProof(
    await request('group-pilot-archive-history-manifest', { ...scope }),
  );
  const manifest = proof.manifest;
  if (
    manifest.scope.id !== scope.id ||
    manifest.scope.groupId !== scope.groupId ||
    !runtime.verify_identity_signature(
      await sender(manifest),
      groupHistoryCopyStatement(manifest),
      base64(proof.signature, pilotSignatureBytes),
    )
  )
    throw unavailable();
  const ref = manifest.ciphertext;
  const bytes = new Uint8Array(ref.bytes);
  for (const position of ref.parts.keys()) {
    const raw = object(
      await request('group-pilot-archive-history-read', { ...scope, position }),
    );
    const part = base64(raw['payload'], partLimit);
    await verifyAttachmentPart(ref, position, part);
    bytes.set(part, position * partLimit);
  }
  if ((await bytesHash(bytes)) !== ref.hash) throw unavailable();
  return { proof, bytes };
}
