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
import type { PilotSignatureVerifier } from '../../shared/openmls-pilot/device-binding.ts';
import {
  groupStageId,
  groupStageManifest,
  groupStageProof,
  groupStageSignature,
  groupStageStatement,
  stageObjectBytes,
  stageTreeRef,
} from '../../shared/openmls-pilot/group-stage.ts';
import type {
  GroupStageManifest,
  GroupStageProof,
  GroupStageScope,
  StageObjectName,
} from '../../shared/openmls-pilot/group-stage.ts';
import type { GroupMlsScope } from '../../shared/openmls-pilot/group-material.ts';
import { fingerprint } from '../../shared/devices/index.ts';
import type { GroupTreeBlockRef } from '../../shared/openmls-pilot/group-tree.ts';
import type { GroupMlsChange } from '../../shared/openmls-pilot/group-membership.ts';
import type { ProtectedTreeDelivery } from './group-tree-join.ts';
import { bytesHash, integer } from '../../shared/vault/index.ts';
import type { Bytes, OpenMlsDevice } from './bindings.ts';
import {
  describeProtectedObject,
  protectedObjectPart,
} from './object-reference.ts';

export type GroupStagePort = (
  operation: string,
  payload: Record<string, unknown>,
) => Promise<unknown>;

export interface GroupStageObjects {
  commit: Bytes;
  welcome: Bytes | null;
  tree?: {
    sealed: Bytes;
    references: GroupTreeBlockRef[];
    blocks: ReadonlyMap<string, Bytes>;
  };
}

export interface PreparedGroupStage {
  id: string;
  proof: GroupStageProof;
}

export async function prepareGroupStage(input: {
  scope: GroupStageScope;
  objects: GroupStageObjects;
  device: Pick<OpenMlsDevice, 'sign_statement'>;
  change?: GroupMlsChange;
}): Promise<PreparedGroupStage> {
  const { scope, objects, device, change } = input;
  const tree = objects.tree
    ? {
        layout: await describeProtectedObject(objects.tree.sealed, 3_000_000),
        blocks: objects.tree.references,
      }
    : null;
  const manifest = groupStageManifest({
    version: change ? 3 : tree ? 2 : 1,
    ...scope,
    commit: await describeProtectedObject(objects.commit, stageObjectBytes),
    welcome: objects.welcome
      ? await describeProtectedObject(objects.welcome, stageObjectBytes)
      : null,
    ...(change ? { change, tree } : tree && { tree }),
  });
  const id = await groupStageId(manifest);
  return {
    id,
    proof: {
      manifest,
      signature: encode(device.sign_statement(groupStageStatement(id))),
    },
  };
}

function progress(value: unknown, positions: number): Set<number> {
  if (!Array.isArray(value) || value.length > positions)
    throw new AccountError(409, 'Experimental group stage progress differs.');
  return new Set(value.map((index: unknown) => integer(index, positions - 1)));
}

async function uploadObject(
  port: GroupStagePort,
  input: {
    scope: GroupMlsScope & { id: string };
    name: StageObjectName;
    ref: AttachmentRef;
    bytes: Bytes;
    progress: unknown;
  },
) {
  const { scope, name, ref, bytes } = input;
  const received = progress(input.progress, ref.parts.length);
  if (bytes.length !== ref.bytes || (await bytesHash(bytes)) !== ref.hash)
    throw new AccountError(
      409,
      'Local group stage bytes differ from the signed stage.',
    );
  for (const [index, part] of ref.parts.entries()) {
    if (received.has(index)) continue;
    const receipt = object(
      await port('group-pilot-stage-put', {
        ...scope,
        name,
        index,
        payload: encode(protectedObjectPart(bytes, index)),
      }),
    );
    if (receipt['index'] !== index || receipt['hash'] !== part.hash)
      throw new AccountError(
        409,
        'Experimental group stage part was not confirmed.',
      );
  }
}

export async function uploadGroupStage(
  port: GroupStagePort,
  prepared: PreparedGroupStage,
  objects: GroupStageObjects,
): Promise<void> {
  const { id, proof } = prepared;
  const { groupId, head, welcome } = proof.manifest;
  const scope = { groupId, head, id };
  if ((objects.welcome === null) !== (welcome === null))
    throw new AccountError(409, 'Local group stage is missing an object.');
  if (Boolean(stageTreeRef(proof.manifest)) !== Boolean(objects.tree))
    throw new AccountError(
      409,
      'Local group stage is missing its protected tree.',
    );
  const reserved = object(await port('group-pilot-stage-reserve', { proof }));
  if (reserved['id'] !== id || typeof reserved['ready'] !== 'boolean')
    throw new AccountError(
      409,
      'Experimental group stage reservation differs.',
    );
  if (!reserved['ready'])
    await uploadPendingObjects(port, { prepared, objects, reserved });
  const receipt = object(await port('group-pilot-stage-confirm', scope));
  if (receipt['id'] !== id || receipt['ready'] !== true)
    throw new AccountError(409, 'Experimental group stage was not confirmed.');
}

async function uploadPendingObjects(
  port: GroupStagePort,
  input: {
    prepared: PreparedGroupStage;
    objects: GroupStageObjects;
    reserved: Record<string, unknown>;
  },
) {
  const {
    prepared: { id, proof },
    objects,
    reserved,
  } = input;
  const manifest = proof.manifest;
  const { groupId, head, commit, welcome } = manifest;
  const scope = { groupId, head, id };
  await uploadObject(port, {
    scope,
    name: 'commit',
    ref: commit,
    bytes: objects.commit,
    progress: reserved['commit'],
  });
  if (welcome && objects.welcome)
    await uploadObject(port, {
      scope,
      name: 'welcome',
      ref: welcome,
      bytes: objects.welcome,
      progress: reserved['welcome'],
    });
  const tree = stageTreeRef(manifest);
  if (tree && objects.tree) {
    await uploadObject(port, {
      scope,
      name: 'tree',
      ref: tree.layout,
      bytes: objects.tree.sealed,
      progress: reserved['tree'],
    });
    await uploadTreeBlocks(port, {
      scope,
      tree: objects.tree,
      missing: reserved['missingBlocks'],
    });
  }
}

async function uploadTreeBlocks(
  port: GroupStagePort,
  input: {
    scope: GroupMlsScope & { id: string };
    tree: NonNullable<GroupStageObjects['tree']>;
    missing: unknown;
  },
) {
  const { scope, tree, missing } = input;
  if (!Array.isArray(missing) || missing.length > tree.references.length)
    throw new AccountError(409, 'Invalid protected tree progress.');
  const references = new Map(tree.references.map((ref) => [ref.hash, ref]));
  for (const raw of missing) {
    const hash = fingerprint(raw);
    const bytes = tree.blocks.get(hash);
    const ref = references.get(hash);
    if (
      !ref ||
      !bytes ||
      bytes.length !== ref.bytes ||
      (await bytesHash(bytes)) !== hash
    )
      throw new AccountError(409, 'Local protected tree block unavailable.');
    const receipt = object(
      await port('group-pilot-stage-tree-put', {
        ...scope,
        hash,
        payload: encode(bytes),
      }),
    );
    if (receipt['hash'] !== hash)
      throw new AccountError(409, 'Experimental tree block was not confirmed.');
  }
}

async function readObject(
  port: GroupStagePort,
  input: {
    scope: GroupMlsScope & { id: string };
    name: StageObjectName;
    ref: AttachmentRef;
  },
): Promise<Bytes> {
  const { scope, name, ref } = input;
  const output = new Uint8Array(ref.bytes);
  for (const index of ref.parts.keys()) {
    const raw = object(
      await port('group-pilot-stage-read', { ...scope, name, index }),
    );
    const bytes = base64(raw['payload'], partLimit);
    await verifyAttachmentPart(ref, index, bytes);
    output.set(bytes, index * partLimit);
  }
  if ((await bytesHash(output)) !== ref.hash)
    throw new AccountError(
      400,
      'Experimental group stage body differs from the signed stage.',
    );
  return output;
}

interface GroupStageReader {
  request: GroupStagePort;
  scope: GroupMlsScope & { id: string };
  publisher: (manifest: GroupStageManifest) => Promise<Bytes>;
  verify: PilotSignatureVerifier;
  omitWelcome?: boolean;
}

export async function readGroupStageManifest(
  input: GroupStageReader,
): Promise<GroupStageManifest> {
  const { request, scope, publisher, verify } = input;
  const proof = groupStageProof(
    await request('group-pilot-stage-manifest', { ...scope }),
  );
  const manifest = proof.manifest;
  const id = await groupStageId(manifest);
  if (
    id !== scope.id ||
    manifest.groupId !== scope.groupId ||
    !verify(
      await publisher(manifest),
      groupStageStatement(id),
      groupStageSignature(proof),
    )
  )
    throw new AccountError(
      403,
      'Experimental group stage signature was rejected.',
    );
  return manifest;
}

export async function readGroupStage(input: GroupStageReader): Promise<{
  manifest: GroupStageManifest;
  objects: Pick<GroupStageObjects, 'commit' | 'welcome'>;
  tree?: ProtectedTreeDelivery;
}> {
  const { request, scope } = input;
  const manifest = await readGroupStageManifest(input);
  const commit = await readObject(request, {
    scope,
    name: 'commit',
    ref: manifest.commit,
  });
  const welcome =
    manifest.welcome && !input.omitWelcome
      ? await readObject(request, {
          scope,
          name: 'welcome',
          ref: manifest.welcome,
        })
      : null;
  const tree = stageTreeRef(manifest);
  if (!tree) return { manifest, objects: { commit, welcome } };
  const sealed = await readObject(request, {
    scope,
    name: 'tree',
    ref: tree.layout,
  });
  return {
    manifest,
    objects: { commit, welcome },
    tree: {
      sealed,
      references: tree.blocks,
      async read(ref) {
        const raw = object(
          await request('group-pilot-stage-tree-read', {
            ...scope,
            hash: ref.hash,
          }),
        );
        return base64(raw['payload'], partLimit);
      },
    },
  };
}
