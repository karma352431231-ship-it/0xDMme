import assert from 'node:assert/strict';
import { log, error as progress } from 'node:console';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { argv, memoryUsage } from 'node:process';
import { performance } from 'node:perf_hooks';
import { URL } from 'node:url';
import { encode } from '../../src/shared/account/index.ts';
import { digest } from '../../src/shared/devices/index.ts';
import { groupContentQuota } from '../../src/shared/group-quota/index.ts';
import {
  groupStageAccounting,
  groupStageId,
  groupStageProof,
  groupStageRowOverhead,
  groupStageSignature,
  groupStageStatement,
} from '../../src/shared/openmls-pilot/group-stage.ts';
import { groupTreeContext } from '../../src/shared/openmls-pilot/group-tree.ts';
import { bytesHash } from '../../src/shared/vault/index.ts';
import { prepareGroupStage } from '../../src/client/openmls-pilot/group-stage.ts';
import { joinProtectedTree } from '../../src/client/openmls-pilot/group-tree-join.ts';
import {
  importTreeKey,
  openTreeLayout,
  sealGroupTree,
} from '../../src/client/openmls-pilot/group-tree.ts';

const devices = Number(argv[2]);
const batchSize = Number(argv[3]);
assert.ok(
  Number.isInteger(devices) && devices > batchSize + 1 && devices <= 6400,
);
assert.ok(Number.isInteger(batchSize) && batchSize >= 2 && batchSize <= 256);
const assets = new URL(
  '../../.local/openmls-group-capacity/assets/',
  import.meta.url,
);
const runtime = await import(new URL('openmls-capacity.js', assets).href);
await runtime.default({
  module_or_path: await readFile(new URL('openmls-capacity_bg.wasm', assets)),
});
assert.equal(runtime.wire_suite(), 0x0020);

function newDevice() {
  const id = randomUUID();
  const client = new runtime.DirectDevice(id);
  return { id, client, key: client.signing_key() };
}

function rosterFor(members) {
  const roster = new runtime.ConversationRoster();
  for (const { id, key } of members) roster.add_device(id, key);
  return roster;
}

function batch(roster, count, deferOne) {
  const additions = rosterFor([]);
  const members = [];
  let sample, offline;
  for (let index = 0; index < count; index++) {
    const device = newDevice();
    additions.add_device(device.id, device.key);
    additions.set_key_package(device.id, device.client.key_package());
    roster.add_device(device.id, device.key);
    members.push({ id: device.id, key: device.key });
    if (index === count - 1) sample = device;
    else if (deferOne && index === 0) offline = device;
    else device.client.free();
  }
  return { additions, members, sample, offline };
}

class ProtectedTreeDisk {
  #directory;
  #publisher;
  #charge = 0;
  #unique = 0;
  #reused = 0;

  constructor(directory, publisher) {
    this.#directory = directory;
    this.#publisher = publisher;
  }

  async save(stage, objects) {
    for (const [hash, bytes] of objects.tree?.blocks ?? []) {
      await writeFile(join(this.#directory, hash), bytes, { flag: 'wx' });
      this.#charge += bytes.length + groupStageRowOverhead;
      this.#unique++;
    }
    if (objects.tree)
      this.#reused += objects.tree.references.length - objects.tree.blocks.size;
    await writeFile(
      join(this.#directory, `${stage.id}-proof`),
      JSON.stringify(stage.proof),
    );
    await writeFile(
      join(this.#directory, `${stage.id}-commit`),
      objects.commit,
    );
    if (objects.welcome)
      await writeFile(
        join(this.#directory, `${stage.id}-welcome`),
        objects.welcome,
      );
    if (objects.tree)
      await writeFile(
        join(this.#directory, `${stage.id}-layout`),
        objects.tree.sealed,
      );
    this.#charge += groupStageAccounting(stage.proof).charge;
  }

  async read(id) {
    const proof = groupStageProof(
      JSON.parse(await readFile(join(this.#directory, `${id}-proof`), 'utf8')),
    );
    assert.equal(await groupStageId(proof.manifest), id);
    assert.ok(
      runtime.verify_identity_signature(
        this.#publisher.key,
        groupStageStatement(id),
        groupStageSignature(proof),
      ),
    );
    const scope = proof.manifest;
    assert.ok(scope.version === 2 && scope.welcome);
    const welcome = Uint8Array.from(
      await readFile(join(this.#directory, `${id}-welcome`)),
    );
    const sealed = Uint8Array.from(
      await readFile(join(this.#directory, `${id}-layout`)),
    );
    assert.equal(await bytesHash(welcome), scope.welcome.hash);
    assert.equal(await bytesHash(sealed), scope.tree.layout.hash);
    return {
      scope,
      welcome,
      delivery: {
        sealed,
        references: scope.tree.blocks,
        read: async (ref) =>
          Uint8Array.from(await readFile(join(this.#directory, ref.hash))),
      },
    };
  }

  evidence() {
    return {
      chargedBytes: this.#charge,
      uniqueBlocks: this.#unique,
      reusedBlocks: this.#reused,
    };
  }
}

async function publishAdmission({
  publisher,
  additions,
  scope,
  previous,
  disk,
}) {
  const staged = publisher.client.stage_admission(additions);
  try {
    const tree = publisher.client.export_staged_ratchet_tree();
    const protectedTree = await sealGroupTree({
      scope,
      runtime,
      tree,
      key: await importTreeKey(
        publisher.client.staged_tree_key(groupTreeContext(scope)),
      ),
      ...(previous && { previous }),
    });
    const objects = {
      commit: staged.take_commit(),
      welcome: staged.take_welcome(),
      tree: protectedTree,
    };
    const stage = await prepareGroupStage({
      scope,
      objects,
      device: publisher.client,
    });
    await disk.save(stage, objects);
    const stats = {
      sequence: scope.sequence,
      treeBytes: tree.length,
      blocks: protectedTree.references.length,
      newBlocks: protectedTree.blocks.size,
      layoutBytes: protectedTree.sealed.length,
      largestBlock: Math.max(
        ...protectedTree.references.map(({ bytes }) => bytes),
      ),
      residentBytes: memoryUsage.rss(),
      ...disk.evidence(),
    };
    progress(JSON.stringify(stats));
    return { id: stage.id, layout: protectedTree.layout, stats };
  } finally {
    staged.free();
    additions.free();
  }
}

async function joinStage(disk, id, target, roster) {
  const { scope, welcome, delivery } = await disk.read(id);
  const layout = await joinProtectedTree({
    device: target.client,
    scope,
    welcome,
    roster,
    delivery,
  });
  layout.dispose();
}

async function rejectRevokedTree(disk, id, revoked) {
  const { scope, delivery } = await disk.read(id);
  await assert.rejects(
    openTreeLayout({
      scope,
      ...delivery,
      key: await importTreeKey(
        revoked.client.current_tree_key(groupTreeContext(scope)),
      ),
    }),
    { name: 'OperationError' },
  );
}

async function checkReplacement({
  publisher,
  latest,
  members,
  disk,
  base,
  previous,
  sequence,
}) {
  const removed = rosterFor([latest]);
  let commit;
  try {
    commit = publisher.client.stage_removal(removed);
    publisher.client.accept_staged_change();
  } finally {
    removed.free();
  }
  const removalScope = { ...base, sequence, previous: previous.id };
  const removalObjects = { commit, welcome: null };
  const removal = await prepareGroupStage({
    scope: removalScope,
    objects: removalObjects,
    device: publisher.client,
  });
  await disk.save(removal, removalObjects);
  const replacement = newDevice();
  const replacementRoster = rosterFor([
    ...members.filter(({ id }) => id !== latest.id),
    replacement,
  ]);
  try {
    const additions = rosterFor([replacement]);
    additions.set_key_package(replacement.id, replacement.client.key_package());
    const next = await publishAdmission({
      publisher,
      additions,
      scope: { ...base, sequence: sequence + 1, previous: removal.id },
      previous: previous.layout,
      disk,
    });
    try {
      await rejectRevokedTree(disk, next.id, latest);
      await joinStage(disk, next.id, replacement, replacementRoster);
      publisher.client.accept_staged_change();
      assert.deepEqual(
        publisher.client.receive_from(
          replacement.client.send(Uint8Array.of(59)),
          replacement.id,
          replacement.key,
        ),
        Uint8Array.of(59),
      );
    } finally {
      next.layout.dispose();
    }
  } finally {
    replacementRoster.free();
    replacement.client.free();
  }
}

function releaseRun({ roster, previous, first, latest }) {
  roster.free();
  previous?.layout.dispose();
  first?.device?.client.free();
  latest?.client.free();
}

async function run(publisher, directory) {
  publisher.client.initialize_staged_conversation(false);
  const start = performance.now();
  const disk = new ProtectedTreeDisk(directory, publisher);
  const roster = rosterFor([publisher]);
  const members = [publisher];
  const base = {
    groupId: randomUUID(),
    mlsId: encode(publisher.client.session_id()),
    head: await digest('synthetic group head'),
    cut: await digest('synthetic group cut'),
    publisher: randomUUID(),
    device: publisher.id,
  };
  let previous = null,
    first,
    latest;
  const stages = [];
  try {
    for (let count = 1; count < devices;) {
      const remaining = devices - count;
      const additions = Math.min(
        batchSize,
        remaining > 1 ? remaining - 1 : remaining,
      );
      const prepared = batch(roster, additions, !first);
      members.push(...prepared.members);
      const scope = {
        ...base,
        sequence: stages.length + 1,
        previous: previous?.id ?? null,
      };
      const stage = await publishAdmission({
        publisher,
        additions: prepared.additions,
        scope,
        previous: previous?.layout,
        disk,
      });
      previous?.layout.dispose();
      previous = stage;
      await joinStage(disk, stage.id, prepared.sample, roster);
      publisher.client.accept_staged_change();
      if (!first) {
        const packet = publisher.client.send(Uint8Array.of(42));
        first = {
          device: prepared.offline,
          members: prepared.members,
          id: stage.id,
          packet,
        };
      }
      latest?.client.free();
      latest = prepared.sample;
      count += additions;
      stages.push(stage.stats);
    }
    const admissionMs = performance.now() - start;
    const initial = rosterFor([publisher, ...first.members]);
    try {
      await joinStage(disk, first.id, first.device, initial);
      assert.deepEqual(
        first.device.client.receive_from(
          first.packet,
          publisher.id,
          publisher.key,
        ),
        Uint8Array.of(42),
      );
    } finally {
      initial.free();
    }
    const atLimit = disk.evidence();
    await checkReplacement({
      publisher,
      latest,
      members,
      disk,
      base,
      previous,
      sequence: stages.length + 1,
    });
    const final = disk.evidence();
    assert.ok(final.chargedBytes < groupContentQuota);
    assert.ok(
      final.reusedBlocks > 0,
      'Use enough devices to exercise block reuse.',
    );
    log(
      JSON.stringify({
        devices,
        batchSize,
        stages: stages.length,
        admissionMs,
        atLimit,
        final,
        availableContentBytes: groupContentQuota - final.chargedBytes,
        delayedJoin: true,
        revokedExporterRejected: true,
        largestBlock: Math.max(
          ...stages.map(({ largestBlock }) => largestBlock),
        ),
        largestLayout: Math.max(
          ...stages.map(({ layoutBytes }) => layoutBytes),
        ),
      }),
    );
  } finally {
    releaseRun({ roster, previous, first, latest });
  }
}

const directory = await mkdtemp(join(tmpdir(), '0xdmme-protected-tree-'));
const publisher = newDevice();
try {
  await run(publisher, directory);
} finally {
  publisher.client.free();
  await rm(directory, { recursive: true, force: true });
}
