import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { groupContentQuota } from '../../src/shared/group-quota/index.ts';

const referenceBytes = 8;

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function describeStage({ group, stage, welcome, tree, layout }) {
  return {
    format: '0xdmme-probe-shared-ratchet-tree-v1',
    group,
    stage,
    welcome: digest(welcome),
    tree: digest(tree),
    treeBytes: tree.byteLength,
    layout: digest(layout),
  };
}

function encodeStatement(statement) {
  return Buffer.from(JSON.stringify(statement));
}

function assembleTree({ layout, nodes, size }) {
  assert.ok(Number.isSafeInteger(size) && size > 0 && size <= 64 * 1024 * 1024);
  assert.equal(layout.length % referenceBytes, 0);
  const tree = Buffer.alloc(size);
  let written = 0;
  for (let position = 0; position < layout.length; position += referenceBytes) {
    const start = layout.readUInt32BE(position);
    const length = layout.readUInt32BE(position + 4);
    assert.ok(length > 0 && start + length <= nodes.length);
    assert.ok(written + length <= tree.length);
    tree.set(nodes.subarray(start, start + length), written);
    written += length;
  }
  assert.equal(written, tree.length);
  return tree;
}

function describeTree({ tree, lengths, dictionary, start }) {
  const layout = Buffer.alloc(lengths.length * referenceBytes);
  const missing = [];
  let offset = 0;
  let storedBytes = start;
  for (const [index, length] of lengths.entries()) {
    const bytes = tree.subarray(offset, offset + length);
    assert.equal(bytes.length, length);
    const hash = digest(bytes);
    let position = dictionary.get(hash);
    if (position === undefined) {
      position = storedBytes;
      storedBytes += length;
      dictionary.set(hash, position);
      missing.push(bytes);
    }
    layout.writeUInt32BE(position, index * referenceBytes);
    layout.writeUInt32BE(length, index * referenceBytes + 4);
    offset += length;
  }
  assert.equal(offset, tree.length);
  return { layout, missing, storedBytes };
}

export async function openSharedTreeProbe({ runtime, groupId, initiator }) {
  const group = Buffer.from(groupId).toString('base64');
  const directory = await mkdtemp(join(tmpdir(), '0xdmme-mls-tree-'));
  const nodesPath = join(directory, 'nodes');
  const dictionary = new Map();
  let treeBytes = 0;
  let uniqueTreeBytes = 0;
  let layoutBytes = 0;
  let proofBytes = 0;
  const path = (stage, name) => join(directory, `${stage}-${name}`);
  return {
    async save({ stage, welcome, tree }) {
      const lengths = runtime.staged_tree_part_lengths(tree);
      const { layout, missing, storedBytes } = describeTree({
        tree,
        lengths,
        dictionary,
        start: uniqueTreeBytes,
      });
      const statement = describeStage({ group, stage, welcome, tree, layout });
      const signature = initiator.client.sign_statement(
        encodeStatement(statement),
      );
      const proof = JSON.stringify({
        statement,
        signature: Buffer.from(signature).toString('base64'),
      });
      await appendFile(nodesPath, Buffer.concat(missing));
      for (const [name, bytes] of Object.entries({ proof, layout, welcome }))
        await writeFile(path(stage, name), bytes, { flag: 'wx' });
      treeBytes += tree.length;
      uniqueTreeBytes = storedBytes;
      layoutBytes += layout.length;
      proofBytes += Buffer.byteLength(proof);
    },
    async open(stage) {
      const [proof, layout, welcome, nodes] = await Promise.all([
        readFile(path(stage, 'proof'), 'utf8'),
        readFile(path(stage, 'layout')),
        readFile(path(stage, 'welcome')),
        readFile(nodesPath),
      ]);
      const { statement, signature } = JSON.parse(proof);
      assert.ok(
        runtime.verify_identity_signature(
          initiator.signingKey,
          encodeStatement(statement),
          Buffer.from(signature, 'base64'),
        ),
      );
      assert.equal(statement.group, group);
      assert.equal(statement.stage, stage);
      assert.equal(digest(layout), statement.layout);
      assert.equal(digest(welcome), statement.welcome);
      const tree = assembleTree({ layout, nodes, size: statement.treeBytes });
      assert.equal(digest(tree), statement.tree);
      return { welcome, tree };
    },
    evidence({ stages, removalCommitBytes }) {
      const detachedStageBytes = stages.reduce(
        (total, stage) => total + stage.commitBytes + stage.welcomeBytes,
        0,
      );
      const storedControlBytes =
        detachedStageBytes +
        removalCommitBytes +
        uniqueTreeBytes +
        layoutBytes +
        proofBytes;
      assert.ok(storedControlBytes < groupContentQuota);
      return {
        treeBytes,
        uniqueTreeBytes,
        layoutBytes,
        proofBytes,
        detachedStageBytes,
        storedControlBytes,
        availableContentBytes: groupContentQuota - storedControlBytes,
      };
    },
    close: () => rm(directory, { recursive: true, force: true }),
  };
}
