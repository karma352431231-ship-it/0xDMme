import {
  AccountError,
  base64,
  encode,
  keys,
  object,
} from '../../shared/account/index.ts';
import { partLimit } from '../../shared/attachments/index.ts';
import { canonical, fingerprint } from '../../shared/devices/index.ts';
import {
  groupTreeBlock,
  groupTreeBlockLimit,
  groupTreeBytes,
  groupTreeContext,
} from '../../shared/openmls-pilot/group-tree.ts';
import type {
  GroupTreeBlockRef,
  GroupTreeScope,
} from '../../shared/openmls-pilot/group-tree.ts';
import { bytesHash, integer } from '../../shared/vault/index.ts';
import {
  openAuthenticatedBytes,
  sealAuthenticatedBytes,
} from '../vault-crypto/index.ts';
import type { Bytes, OpenMlsBindings } from './bindings.ts';

const blockSlots = 32;
const maximumBlockPlaintext = partLimit - 28;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

interface TreeEntry extends GroupTreeBlockRef {
  plainHash: string;
  key: Bytes;
}

type TreeIdentity = Pick<GroupTreeScope, 'groupId' | 'mlsId'>;

function invalidTree() {
  return new AccountError(400, 'Experimental protected group tree differs.');
}

/** A locally verified layout owns the block keys until the caller disposes it. */
export interface GroupTreeLayout {
  dispose(): void;
}

class TreeLayout implements GroupTreeLayout {
  private readonly index: Map<string, TreeEntry>;
  private readonly identity: TreeIdentity;
  private readonly entries: readonly TreeEntry[];
  private active = true;
  readonly bytes: number;
  readonly hash: string;

  constructor(
    identity: TreeIdentity,
    entries: readonly TreeEntry[],
    bytes: number,
    hash: string,
  ) {
    this.identity = { groupId: identity.groupId, mlsId: identity.mlsId };
    this.entries = entries;
    this.bytes = bytes;
    this.hash = hash;
    this.index = new Map(entries.map((entry) => [entry.plainHash, entry]));
  }

  sameTree(identity: TreeIdentity): boolean {
    return (
      this.active &&
      this.identity.groupId === identity.groupId &&
      this.identity.mlsId === identity.mlsId
    );
  }

  previousBlock(hash: string): TreeEntry | undefined {
    const entry = this.index.get(hash);
    if (entry) return { ...entry, key: entry.key.slice() };
    return undefined;
  }

  orderedBlocks(): Iterable<TreeEntry> {
    return this.entries.values();
  }

  references(): GroupTreeBlockRef[] {
    return [
      ...new Map(
        this.entries.map(({ hash, bytes }) => [hash, { hash, bytes }]),
      ).values(),
    ].sort((first, second) => (first.hash < second.hash ? -1 : 1));
  }

  dispose(): void {
    for (const { key } of this.entries) key.fill(0);
    this.index.clear();
    this.active = false;
  }
}

export async function importTreeKey(raw: Bytes): Promise<CryptoKey> {
  try {
    if (raw.length !== 32) throw invalidTree();
    return await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, [
      'encrypt',
      'decrypt',
    ]);
  } finally {
    raw.fill(0);
  }
}

function blockContext(identity: TreeIdentity, plainHash: string): Bytes {
  return encoder.encode(
    canonical([
      '0xDMme group tree block v1',
      identity.groupId,
      identity.mlsId,
      plainHash,
    ]),
  );
}

/** OpenMLS supplies the lengths of the encoded optional nodes. Group them into
 * stable blocks so unchanged spans reuse their ciphertext across stages. */
function* treeBlocks(tree: Bytes, lengths: Uint32Array): Generator<Bytes> {
  let start = 0;
  let offset = 0;
  for (const [index, length] of lengths.entries()) {
    if (!length || length > maximumBlockPlaintext) throw invalidTree();
    if (
      index > 0 &&
      ((index - 1) % blockSlots === 0 ||
        offset - start + length > maximumBlockPlaintext)
    ) {
      yield tree.subarray(start, offset);
      start = offset;
    }
    offset += length;
  }
  if (offset !== tree.length) throw invalidTree();
  if (start < offset) yield tree.subarray(start, offset);
}

async function newBlock(
  identity: TreeIdentity,
  plain: Bytes,
  plainHash: string,
) {
  const raw = crypto.getRandomValues(new Uint8Array(32));
  try {
    const sealed = await sealAuthenticatedBytes(
      await importTreeKey(raw.slice()),
      plain,
      blockContext(identity, plainHash),
    );
    return {
      entry: {
        hash: await bytesHash(sealed),
        bytes: sealed.length,
        plainHash,
        key: raw,
      },
      sealed,
    };
  } catch (error) {
    raw.fill(0);
    throw error;
  }
}

async function prepareLayout(input: {
  scope: GroupTreeScope;
  tree: Bytes;
  lengths: Uint32Array;
  previous?: GroupTreeLayout;
}) {
  const { scope, tree, lengths, previous } = input;
  if (
    previous &&
    (!(previous instanceof TreeLayout) || !previous.sameTree(scope))
  )
    throw invalidTree();
  const entries: TreeEntry[] = [];
  const blocks = new Map<string, Bytes>();
  const seen = new Map<string, TreeEntry>();
  try {
    for (const plain of treeBlocks(tree, lengths)) {
      const plainHash = await bytesHash(plain);
      let entry = seen.get(plainHash) ?? previous?.previousBlock(plainHash);
      if (!entry) {
        const fresh = await newBlock(scope, plain, plainHash);
        entry = fresh.entry;
        blocks.set(entry.hash, fresh.sealed);
      }
      seen.set(plainHash, entry);
      entries.push(entry);
    }
    return {
      blocks,
      layout: new TreeLayout(
        scope,
        entries,
        tree.length,
        await bytesHash(tree),
      ),
    };
  } catch (error) {
    for (const { key } of entries) key.fill(0);
    throw error;
  }
}

function encodeLayout(layout: TreeLayout): Bytes {
  return encoder.encode(
    JSON.stringify({
      bytes: layout.bytes,
      hash: layout.hash,
      entries: [...layout.orderedBlocks()].map(({ key, ...entry }) => ({
        ...entry,
        key: encode(key),
      })),
    }),
  );
}

export async function sealGroupTree(input: {
  scope: GroupTreeScope;
  tree: Bytes;
  runtime: OpenMlsBindings;
  key: CryptoKey;
  previous?: GroupTreeLayout;
}): Promise<{
  sealed: Bytes;
  references: GroupTreeBlockRef[];
  blocks: ReadonlyMap<string, Bytes>;
  layout: GroupTreeLayout;
}> {
  const { runtime, tree, key, scope, previous } = input;
  if (
    !runtime.staged_tree_part_lengths ||
    !tree.length ||
    tree.length > groupTreeBytes
  )
    throw invalidTree();
  const lengths = runtime.staged_tree_part_lengths(tree);
  const { layout, blocks } = await prepareLayout({
    scope,
    tree,
    lengths,
    ...(previous && { previous }),
  });
  const raw = encodeLayout(layout);
  try {
    const sealed = await sealAuthenticatedBytes(
      key,
      raw,
      groupTreeContext(scope),
    );
    return { sealed, references: layout.references(), blocks, layout };
  } catch (error) {
    layout.dispose();
    throw error;
  } finally {
    raw.fill(0);
  }
}

function entryValue(raw: unknown): TreeEntry {
  const data = object(raw);
  keys(data, ['hash', 'bytes', 'plainHash', 'key']);
  const ref = groupTreeBlock({ hash: data['hash'], bytes: data['bytes'] });
  const plainHash = fingerprint(data['plainHash']);
  const key = base64(data['key'], 32);
  if (key.length !== 32) {
    key.fill(0);
    throw invalidTree();
  }
  return { ...ref, plainHash, key };
}

function parseLayout(scope: TreeIdentity, value: unknown): TreeLayout {
  const data = object(value);
  keys(data, ['bytes', 'hash', 'entries']);
  const bytes = integer(data['bytes'], groupTreeBytes);
  const hash = fingerprint(data['hash']);
  if (
    !bytes ||
    !Array.isArray(data['entries']) ||
    !data['entries'].length ||
    data['entries'].length > groupTreeBlockLimit
  )
    throw invalidTree();
  const entries: TreeEntry[] = [];
  try {
    for (const entry of data['entries']) entries.push(entryValue(entry));
    if (entries.reduce((total, entry) => total + entry.bytes - 28, 0) !== bytes)
      throw invalidTree();
    return new TreeLayout(scope, entries, bytes, hash);
  } catch (error) {
    for (const { key } of entries) key.fill(0);
    throw error;
  }
}

/** Save the verified layout inside the sealed local MLS checkpoint. */
export function snapshotGroupTreeLayout(
  scope: TreeIdentity,
  layout: GroupTreeLayout,
): Bytes {
  if (!(layout instanceof TreeLayout) || !layout.sameTree(scope))
    throw invalidTree();
  return encodeLayout(layout);
}

export function restoreGroupTreeLayout(
  scope: TreeIdentity,
  bytes: Bytes,
): GroupTreeLayout {
  if (!bytes.length || bytes.length > 3_000_000) throw invalidTree();
  return parseLayout(scope, JSON.parse(decoder.decode(bytes)) as unknown);
}

export async function openTreeLayout(input: {
  scope: GroupTreeScope;
  sealed: Bytes;
  references: readonly GroupTreeBlockRef[];
  key: CryptoKey;
}): Promise<GroupTreeLayout> {
  const { scope, key, sealed, references } = input;
  const raw = await openAuthenticatedBytes(
    key,
    sealed,
    groupTreeContext(scope),
  );
  try {
    const layout = parseLayout(
      scope,
      JSON.parse(decoder.decode(raw)) as unknown,
    );
    if (canonical(layout.references()) !== canonical(references)) {
      layout.dispose();
      throw invalidTree();
    }
    return layout;
  } finally {
    raw.fill(0);
  }
}

async function openTreeBlock(
  identity: TreeIdentity,
  entry: TreeEntry,
  sealed: Bytes,
) {
  if (sealed.length !== entry.bytes || (await bytesHash(sealed)) !== entry.hash)
    throw invalidTree();
  const plain = await openAuthenticatedBytes(
    await importTreeKey(entry.key.slice()),
    sealed,
    blockContext(identity, entry.plainHash),
  );
  if ((await bytesHash(plain)) !== entry.plainHash) throw invalidTree();
  return plain;
}

export async function reconstructGroupTree(input: {
  scope: GroupTreeScope;
  layout: GroupTreeLayout;
  read: (ref: GroupTreeBlockRef) => Promise<Bytes>;
}): Promise<Bytes> {
  const { scope, layout, read } = input;
  if (!(layout instanceof TreeLayout) || !layout.sameTree(scope))
    throw invalidTree();
  const tree = new Uint8Array(layout.bytes);
  let position = 0;
  for (const entry of layout.orderedBlocks()) {
    const plain = await openTreeBlock(
      scope,
      entry,
      await read({ hash: entry.hash, bytes: entry.bytes }),
    );
    tree.set(plain, position);
    position += plain.length;
  }
  if (position !== tree.length || (await bytesHash(tree)) !== layout.hash)
    throw invalidTree();
  return tree;
}
