import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { log, error as progress } from 'node:console';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { argv, memoryUsage } from 'node:process';
import { URL } from 'node:url';
import { deviceLimit } from '../../src/shared/devices/index.ts';
import { groupParticipantLimit } from '../../src/shared/groups/index.ts';
import { pilotBodyLimit } from '../../src/shared/openmls-pilot/index.ts';
import { openSharedTreeProbe } from './group-tree-storage-probe.mjs';
import { openStagePartsProbe } from './stage-parts-probe.mjs';

const [members, devicesEach, batchSize] = argv.slice(2, 5).map(Number);
const modes = argv.slice(5);
assert.equal(new Set(modes).size, modes.length);
assert.ok(
  modes.every((mode) =>
    ['--last-alone', '--parts', '--shared-tree'].includes(mode),
  ),
);
const lastDeviceAlone = modes.includes('--last-alone');
const transferParts = modes.includes('--parts');
const shareTrees = modes.includes('--shared-tree');
assert.ok(
  Number.isInteger(members) && members >= 2 && members <= groupParticipantLimit,
);
assert.ok(
  Number.isInteger(devicesEach) &&
    devicesEach >= 1 &&
    devicesEach <= deviceLimit,
);
assert.ok(Number.isInteger(batchSize) && batchSize >= 1 && batchSize <= 256);
if (shareTrees)
  assert.ok(batchSize >= 2, 'The delayed join needs an offline device.');
const devices = members * devicesEach;
assert.ok(devices > batchSize + 1, 'Use at least two admission batches.');

const assets = new URL(
  '../../.local/openmls-group-capacity/assets/',
  import.meta.url,
);
const runtime = await import(new URL('openmls-capacity.js', assets).href);
await runtime.default({
  module_or_path: await readFile(new URL('openmls-capacity_bg.wasm', assets)),
});
assert.equal(runtime.wire_suite(), 0x0020);

function createDevice() {
  const id = randomUUID();
  const client = new runtime.DirectDevice(id);
  return { id, client, signingKey: client.signing_key() };
}

function addDevice(roster, { id, signingKey }) {
  roster.add_device(id, signingKey);
}

function rosterFor(entries) {
  const roster = new runtime.ConversationRoster();
  try {
    for (const entry of entries) addDevice(roster, entry);
    return roster;
  } catch (error) {
    roster.free();
    throw error;
  }
}

function prepareDevice({ additions, fullRoster, retain }) {
  const device = createDevice();
  let handedOff = false;
  try {
    addDevice(additions, device);
    addDevice(fullRoster, device);
    const keyPackage = device.client.key_package();
    additions.set_key_package(device.id, keyPackage);
    handedOff = retain;
    return {
      member: { id: device.id, signingKey: device.signingKey },
      bytes: keyPackage.length,
      sample: retain ? device : undefined,
    };
  } finally {
    if (!handedOff) device.client.free();
  }
}

function prepareBatch({ size, fullRoster, keepOffline }) {
  const additions = rosterFor([]);
  const members = [];
  let sample, offline;
  let keyPackageBytes = 0;
  try {
    for (let index = 0; index < size; index++) {
      const prepared = prepareDevice({
        additions,
        fullRoster,
        retain: index + 1 === size || (keepOffline && index === 0),
      });
      members.push(prepared.member);
      keyPackageBytes += prepared.bytes;
      if (index + 1 === size) sample = prepared.sample;
      else if (prepared.sample) offline = prepared.sample;
    }
    return { additions, members, sample, offline, keyPackageBytes };
  } catch (error) {
    sample?.client.free();
    offline?.client.free();
    additions.free();
    throw error;
  }
}

function validateApplication(target, author, packet, plaintext) {
  assert.deepEqual(
    target.client.receive_from(packet, author.id, author.signingKey),
    plaintext,
  );
}

function admissionBytes(groupId, stage, commit, welcome) {
  return Buffer.byteLength(
    JSON.stringify({
      operation: 'group-admission-probe',
      group: Buffer.from(groupId).toString('base64'),
      stage,
      commit: Buffer.from(commit).toString('base64'),
      welcome: Buffer.from(welcome).toString('base64'),
    }),
  );
}

async function receiveAdmission({ transfer, sharedTree, admission }) {
  const received = transfer ? await transfer.transfer(admission) : admission;
  if (!sharedTree) return { ...received, parts: received.parts ?? 0 };
  await sharedTree.save(admission);
  const reopened = await sharedTree.open(admission.stage);
  assert.equal(
    Buffer.compare(reopened.tree, admission.tree),
    0,
    'Reconstructed tree changed.',
  );
  assert.equal(
    Buffer.compare(reopened.welcome, received.welcome),
    0,
    'Stored Welcome changed.',
  );
  return { ...received, ...reopened, parts: received.parts ?? 0 };
}

function joinAdmission({ target, delivery, initiator, roster }) {
  if (delivery.tree)
    target.client.join_staged_conversation(
      delivery.welcome,
      initiator.id,
      roster,
      delivery.tree,
    );
  else target.client.join_conversation(delivery.welcome, initiator.id, roster);
}

async function measureAdmission({
  initiator,
  groupId,
  fullRoster,
  offset,
  stage,
  transport,
  sharedTree,
}) {
  const began = performance.now();
  const remaining = devices - offset;
  const available =
    lastDeviceAlone && remaining > 1 ? remaining - 1 : remaining;
  const added = Math.min(batchSize, available);
  const batch = prepareBatch({
    size: added,
    fullRoster,
    keepOffline: sharedTree && stage === 1,
  });
  const { additions, members, sample, offline, keyPackageBytes } = batch;
  const prepareMs = performance.now() - began;
  try {
    const invitation = initiator.client.stage_admission(additions);
    let commit, welcome;
    try {
      commit = invitation.take_commit();
      welcome = invitation.take_welcome();
    } finally {
      invitation.free();
    }
    const generatedAt = performance.now();
    const tree = sharedTree
      ? initiator.client.export_staged_ratchet_tree()
      : null;
    const treeExportMs = performance.now() - generatedAt;
    const requestBytes = admissionBytes(groupId, stage, commit, welcome);
    const preparedAt = performance.now();
    const delivery = await receiveAdmission({
      transfer: transport,
      sharedTree,
      admission: {
        stage,
        commit,
        welcome,
        tree,
        originalRequestBytes: requestBytes,
      },
    });
    const transferredAt = performance.now();
    initiator.client.accept_staged_change();
    const commitMs =
      generatedAt - began - prepareMs + performance.now() - transferredAt;
    const joining = performance.now();
    joinAdmission({ target: sample, delivery, initiator, roster: fullRoster });
    const joinMs = performance.now() - joining;
    assert.deepEqual(sample.client.session_id(), groupId);
    const stats = {
      stage,
      added,
      joinedDevices: offset + added,
      keyPackageBytes,
      commitBytes: commit.length,
      welcomeBytes: welcome.length,
      requestBytes,
      ...(transport
        ? { transferMs: transferredAt - preparedAt, parts: delivery.parts }
        : {}),
      ...(tree ? { treeBytes: tree.length, treeExportMs } : {}),
      prepareMs,
      commitMs,
      joinMs,
      residentBytes: memoryUsage.rss(),
    };
    progress(JSON.stringify(stats));
    return { sample, offline, commit: delivery.commit, members, stats };
  } catch (error) {
    sample.client.free();
    offline?.client.free();
    throw error;
  } finally {
    additions.free();
  }
}

async function verifyDelayedJoin({
  sharedTree,
  initiator,
  first,
  lastStage,
  groupId,
  firstPacket,
  changes,
  empty,
}) {
  const { offline, members } = first;
  const roster = rosterFor([initiator, ...members]);
  const snapshot = offline.client.export_device_for_sealing();
  try {
    const delivery = await sharedTree.open(1);
    const later = await sharedTree.open(lastStage);
    const wrong = runtime.DirectDevice.restore_device(
      offline.id,
      offline.signingKey,
      snapshot,
    );
    try {
      assert.throws(
        () =>
          joinAdmission({
            target: { client: wrong },
            delivery: { ...delivery, tree: later.tree },
            initiator,
            roster,
          }),
        /OpenMLS Welcome verification/u,
      );
    } finally {
      wrong.free();
    }
    joinAdmission({ target: offline, delivery, initiator, roster });
    assert.deepEqual(offline.client.session_id(), groupId);
    validateApplication(offline, initiator, firstPacket, Uint8Array.of(10));
    const catchUpMs = catchUp({ initiator, target: offline, changes, empty });
    const plaintext = Uint8Array.of(61);
    validateApplication(
      initiator,
      offline,
      offline.client.send(plaintext),
      plaintext,
    );
    return {
      delayedJoinFromDisk: true,
      wrongEpochTreeRejected: true,
      delayedCatchUpMs: catchUpMs,
    };
  } finally {
    snapshot.fill(0);
    roster.free();
  }
}

function applyChange({ target, initiator, commit, additions, removals }) {
  target.client.apply_staged_change(
    commit,
    initiator.id,
    initiator.signingKey,
    additions,
    removals,
  );
}

function verifyUnlistedAddition({ initiator, first, next, empty, groupId }) {
  const { sample, members } = first;
  const roster = rosterFor([initiator, ...members]);
  let snapshot;
  try {
    snapshot = sample.client.export_conversation_for_sealing(roster);
    const client = runtime.DirectDevice.restore_conversation(
      sample.id,
      groupId,
      snapshot,
      roster,
    );
    try {
      assert.throws(
        () =>
          applyChange({
            target: { client },
            initiator,
            commit: next.commit,
            additions: empty,
            removals: empty,
          }),
        /unknown roster device/u,
      );
    } finally {
      client.free();
    }
  } finally {
    snapshot?.fill(0);
    roster.free();
  }
}

function catchUp({ initiator, target, changes, empty }) {
  if (changes.length > 1)
    assert.throws(
      () =>
        applyChange({
          target,
          initiator,
          commit: changes.at(-1).commit,
          additions: empty,
          removals: empty,
        }),
      /membership authentication or order/u,
    );
  const began = performance.now();
  for (const { commit, members } of changes) {
    const additions = rosterFor(members);
    try {
      applyChange({ target, initiator, commit, additions, removals: empty });
    } finally {
      additions.free();
    }
  }
  const { commit, members } = changes.at(-1);
  const last = rosterFor(members);
  try {
    assert.throws(() =>
      applyChange({
        target,
        initiator,
        commit,
        additions: last,
        removals: empty,
      }),
    );
  } finally {
    last.free();
  }
  return performance.now() - began;
}

function verifyRemoval({ initiator, early, late, groupId, empty }) {
  const removals = rosterFor([late]);
  const plaintext = Uint8Array.of(51);
  try {
    const commit = initiator.client.stage_removal(removals);
    initiator.client.accept_staged_change();
    for (const target of [early, late])
      applyChange({ target, initiator, commit, additions: empty, removals });
    assert.deepEqual(initiator.client.session_id(), groupId);
    const packet = initiator.client.send(plaintext);
    validateApplication(early, initiator, packet, plaintext);
    assert.throws(() =>
      late.client.receive_from(packet, initiator.id, initiator.signingKey),
    );
    assert.throws(() => late.client.send(plaintext));
    return commit.length;
  } finally {
    removals.free();
  }
}

function checkpoint({ target, initiator, fullRoster, groupId }) {
  const began = performance.now();
  let snapshot;
  try {
    snapshot = target.client.export_conversation_for_sealing(fullRoster);
  } catch (error) {
    if (error instanceof Error && error.message === 'OpenMLS snapshot size')
      return { checkpointLimitExceeded: true, checkpointRestored: false };
    throw error;
  }
  try {
    const resumed = runtime.DirectDevice.restore_conversation(
      target.id,
      groupId,
      snapshot,
      fullRoster,
    );
    try {
      const plaintext = Uint8Array.of(19);
      validateApplication(
        initiator,
        target,
        resumed.send(plaintext),
        plaintext,
      );
      return {
        checkpointBytes: snapshot.length,
        checkpointRestoreMs: performance.now() - began,
        checkpointRestored: true,
      };
    } finally {
      resumed.free();
    }
  } finally {
    snapshot.fill(0);
  }
}

function verifyTraffic({
  initiator,
  early,
  late,
  firstPacket,
  changes,
  empty,
}) {
  assert.throws(() =>
    late.client.receive_from(firstPacket, initiator.id, initiator.signingKey),
  );
  const catchUpMs = catchUp({ initiator, target: early, changes, empty });
  const plaintext = Uint8Array.of(25);
  const packet = initiator.client.send(plaintext);
  for (const target of [early, late])
    validateApplication(target, initiator, packet, plaintext);
  validateApplication(late, early, early.client.send(plaintext), plaintext);
  validateApplication(early, late, late.client.send(plaintext), plaintext);
  return { catchUpMs, applicationPacketBytes: packet.length };
}

function stageTransport(initiator, groupId) {
  if (!transferParts) return null;
  return openStagePartsProbe({
    groupId,
    sign: (statement) => initiator.client.sign_statement(statement),
    verify: (statement, signature) =>
      runtime.verify_identity_signature(
        initiator.signingKey,
        statement,
        signature,
      ),
  });
}

function reportRun({
  stages,
  admissionMs,
  traffic,
  recovery,
  removalCommitBytes,
  transport,
  sharedTree,
  delayedJoin,
}) {
  const overLimit = stages.filter(
    ({ requestBytes }) => requestBytes > pilotBodyLimit,
  );
  log(
    JSON.stringify({
      members,
      devicesEach,
      devices,
      batchSize,
      lastDeviceAlone,
      pilotBodyLimit,
      stages,
      admissionMs,
      ...traffic,
      ...recovery,
      removalCommitBytes,
      maxRequestBytes: Math.max(
        ...stages.map(({ requestBytes }) => requestBytes),
      ),
      stagesOverLimit: overLimit.length,
      firstStageOverLimit: overLimit[0]?.stage ?? null,
      transport: transport?.evidence() ?? null,
      sharedTree: sharedTree?.evidence({ stages, removalCommitBytes }) ?? null,
      ...delayedJoin,
      totalTransferMs: stages.reduce(
        (total, stage) => total + (stage.transferMs ?? 0),
        0,
      ),
      totalStageObjectBytes: stages.reduce(
        (total, stage) => total + stage.commitBytes + stage.welcomeBytes,
        0,
      ),
      liveDeliveryDuringAdmission: true,
      newDeviceDeniedOldEpoch: true,
      returningDeviceCaughtUp: true,
      duplicateCommitRejected: true,
      unlistedAdditionRejected: true,
      removedDeviceDeniedWithinSameGroup: true,
    }),
  );
}

function releaseAdmissionSamples(first, late) {
  late?.client.free();
  first?.sample.client.free();
  first?.offline?.client.free();
}

async function run() {
  const initiator = createDevice();
  const fullRoster = rosterFor([initiator]);
  const empty = rosterFor([]);
  const changes = [];
  const stages = [];
  let first, late, firstPacket;
  let transport, sharedTree;
  const began = performance.now();
  try {
    initiator.client.initialize_staged_conversation(!shareTrees);
    const groupId = initiator.client.session_id();
    transport = await stageTransport(initiator, groupId);
    if (shareTrees)
      sharedTree = await openSharedTreeProbe({ runtime, groupId, initiator });
    let offset = 1;
    while (offset < devices) {
      const { sample, offline, commit, members, stats } =
        await measureAdmission({
          initiator,
          groupId,
          fullRoster,
          offset,
          stage: stages.length + 1,
          transport,
          sharedTree,
        });
      offset += stats.added;
      stages.push(stats);
      if (first) {
        late?.client.free();
        late = sample;
        changes.push({ commit, members });
      } else {
        first = { sample, offline, members };
        const plaintext = Uint8Array.of(10);
        firstPacket = initiator.client.send(plaintext);
        validateApplication(sample, initiator, firstPacket, plaintext);
      }
    }
    const admissionMs = performance.now() - began;
    const early = first.sample;
    verifyUnlistedAddition({
      initiator,
      first,
      next: changes[0],
      empty,
      groupId,
    });
    const traffic = verifyTraffic({
      initiator,
      early,
      late,
      firstPacket,
      changes,
      empty,
    });
    const recovery = checkpoint({
      target: late,
      initiator,
      fullRoster,
      groupId,
    });
    const delayedJoin =
      sharedTree &&
      (await verifyDelayedJoin({
        sharedTree,
        initiator,
        first,
        lastStage: stages.length,
        groupId,
        firstPacket,
        changes,
        empty,
      }));
    const removalCommitBytes = verifyRemoval({
      initiator,
      early,
      late,
      groupId,
      empty,
    });
    reportRun({
      stages,
      admissionMs,
      traffic,
      recovery,
      removalCommitBytes,
      transport,
      sharedTree,
      delayedJoin,
    });
  } finally {
    releaseAdmissionSamples(first, late);
    initiator.client.free();
    fullRoster.free();
    empty.free();
    await Promise.all([transport?.close(), sharedTree?.close()]);
  }
}

await run();
