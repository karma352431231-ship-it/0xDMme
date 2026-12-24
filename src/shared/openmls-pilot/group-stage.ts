import { AccountError, base64, keys, object, uuid } from '../account/index.ts';
import { attachmentRef, partLimit } from '../attachments/index.ts';
import type { AttachmentRef } from '../attachments/index.ts';
import { canonical, digest, fingerprint } from '../devices/index.ts';
import { integer } from '../vault/index.ts';
import { encodedBytes, pilotSignatureBytes } from './index.ts';
import { groupTreeReference } from './group-tree.ts';
import type { GroupTreeReference, GroupTreeScope } from './group-tree.ts';
import { groupMlsChange } from './group-membership.ts';
import type { GroupMlsChange } from './group-membership.ts';

export const stageObjectBytes = 64 * 1024 * 1024;
export const stagePartLimit = Math.ceil(stageObjectBytes / partLimit);
export const stageObjectNames = ['commit', 'welcome', 'tree'] as const;
export const groupStageRowOverhead = 512;
export type StageObjectName = (typeof stageObjectNames)[number];

export type GroupStageScope = GroupTreeScope;

interface GroupStageCore extends GroupStageScope {
  commit: AttachmentRef;
  welcome: AttachmentRef | null;
}

export type GroupStageManifest = GroupStageCore &
  (
    | { version: 1 }
    | { version: 2; tree: GroupTreeReference }
    | { version: 3; tree: GroupTreeReference | null; change: GroupMlsChange }
  );

export interface GroupStageProof {
  manifest: GroupStageManifest;
  signature: string;
}

export function stageObjectName(input: unknown): StageObjectName {
  if (input !== 'commit' && input !== 'welcome' && input !== 'tree')
    throw new AccountError(400, 'Invalid group stage object.');
  return input;
}

export function groupStageManifest(raw: unknown): GroupStageManifest {
  const data = object(raw);
  const version = stageVersion(data['version']);
  const fields = [
    'version',
    'groupId',
    'head',
    'cut',
    'mlsId',
    'sequence',
    'previous',
    'publisher',
    'device',
    'commit',
    'welcome',
  ];
  keys(data, stageFields(fields, version));
  const chain = stageChain(data);
  const commit = attachmentRef(data['commit'], stageObjectBytes);
  const welcome =
    data['welcome'] === null
      ? null
      : attachmentRef(data['welcome'], stageObjectBytes);
  if (commit.id === welcome?.id)
    throw new AccountError(400, 'Group stage object IDs must be distinct.');
  const core = {
    groupId: uuid(data['groupId']),
    head: fingerprint(data['head']),
    cut: fingerprint(data['cut']),
    mlsId: encodedBytes(data['mlsId'], 16, true),
    ...chain,
    publisher: uuid(data['publisher']),
    device: uuid(data['device']),
    commit,
    welcome,
  };
  if (version === 1) return { ...core, version: 1 };
  if (version === 2)
    return { ...core, version: 2, tree: stageTree(data['tree'], core) };
  return stageWithChange(data, core);
}

function stageVersion(value: unknown): 1 | 2 | 3 {
  if (value !== 1 && value !== 2 && value !== 3)
    throw new AccountError(400, 'Invalid group stage version.');
  return value;
}

function stageFields(fields: string[], version: 1 | 2 | 3): string[] {
  if (version === 3) return [...fields, 'tree', 'change'];
  return version === 2 ? [...fields, 'tree'] : fields;
}

function stageTree(raw: unknown, core: GroupStageCore): GroupTreeReference {
  const tree = groupTreeReference(raw);
  if (
    !core.welcome ||
    tree.layout.id === core.commit.id ||
    tree.layout.id === core.welcome.id
  )
    throw new AccountError(400, 'Invalid protected group stage objects.');
  return tree;
}

function stageWithChange(
  data: Record<string, unknown>,
  core: GroupStageCore,
): GroupStageManifest {
  const change = groupMlsChange(data['change']);
  const tree = data['tree'] === null ? null : stageTree(data['tree'], core);
  if (
    (core.sequence === 1 && !change.host) ||
    (change.host &&
      (change.host.accountId !== core.publisher ||
        change.host.deviceId !== core.device)) ||
    Boolean(change.additions.length) !== Boolean(core.welcome) ||
    Boolean(tree) !== Boolean(core.welcome)
  )
    throw new AccountError(400, 'Invalid signed group stage membership.');
  return { ...core, version: 3, tree, change };
}

export function stageTreeRef(
  manifest: GroupStageManifest,
): GroupTreeReference | null {
  return manifest.version === 1 ? null : manifest.tree;
}

function stageChain(data: Record<string, unknown>) {
  const sequence = integer(data['sequence'], Number.MAX_SAFE_INTEGER);
  const previous =
    data['previous'] === null ? null : fingerprint(data['previous']);
  if (!sequence || (sequence === 1) !== (previous === null))
    throw new AccountError(400, 'Invalid group stage sequence.');
  return { sequence, previous };
}

export function stageObjectRef(
  manifest: GroupStageManifest,
  name: StageObjectName,
): AttachmentRef | null {
  if (name === 'tree') return stageTreeRef(manifest)?.layout ?? null;
  return manifest[name];
}

/** Reservation includes the future object bytes and the persisted proof and references. */
export function groupStageAccounting(proof: GroupStageProof) {
  const manifest = proof.manifest;
  const objects = stageObjectNames.flatMap((name) => {
    const ref = stageObjectRef(manifest, name);
    return ref ? [ref] : [];
  });
  const bytes = objects.reduce((sum, ref) => sum + ref.bytes, 0);
  const parts = objects.reduce((sum, ref) => sum + ref.parts.length, 0);
  const blocks = stageTreeRef(manifest)?.blocks.length ?? 0;
  return {
    bytes,
    charge:
      bytes +
      new TextEncoder().encode(JSON.stringify(proof)).length +
      groupStageRowOverhead * (1 + parts + blocks),
  };
}

export function groupStageProof(raw: unknown): GroupStageProof {
  const data = object(raw);
  keys(data, ['manifest', 'signature']);
  return {
    manifest: groupStageManifest(data['manifest']),
    signature: encodedBytes(data['signature'], pilotSignatureBytes, true),
  };
}

export function groupStageId(manifest: GroupStageManifest): Promise<string> {
  return digest(
    canonical([`0xDMme group MLS stage v${manifest.version}`, manifest]),
  );
}

export function groupStageStatement(id: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(
    canonical(['0xDMme group MLS stage signature v1', fingerprint(id)]),
  );
}

export function groupStageSignature(proof: GroupStageProof) {
  return base64(proof.signature, pilotSignatureBytes);
}
