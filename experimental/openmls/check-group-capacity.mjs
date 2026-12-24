import assert from 'node:assert/strict';
import { log } from 'node:console';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { argv, memoryUsage } from 'node:process';
import { URL } from 'node:url';
import { deviceLimit } from '../../src/shared/devices/index.ts';
import { groupParticipantLimit } from '../../src/shared/groups/index.ts';

const [membersInput, devicesInput, optionalMode] = argv.slice(2);
const members = Number(membersInput);
const devicesEach = Number(devicesInput);
const renewing = optionalMode === '--renew';
assert.ok(
  Number.isInteger(members) && members >= 2 && members <= groupParticipantLimit,
);
assert.ok(
  Number.isInteger(devicesEach) &&
    devicesEach >= 1 &&
    devicesEach <= deviceLimit,
);
assert.ok(optionalMode === undefined || renewing);
const count = members * devicesEach;
assert.ok(
  !renewing || count >= 3,
  'The renewal fixture needs a surviving peer.',
);
const directory = new URL(
  '../../.local/openmls-group-capacity/assets/',
  import.meta.url,
);
const runtime = await import(new URL('openmls-capacity.js', directory).href);
await runtime.default({
  module_or_path: await readFile(
    new URL('openmls-capacity_bg.wasm', directory),
  ),
});
assert.equal(runtime.wire_suite(), 0x0020);

const appMessage = Uint8Array.of(12, 48, 91);

function createInitialDevice() {
  const id = randomUUID();
  const client = new runtime.DirectDevice(id);
  return { id, client, signingKey: client.signing_key() };
}

function restoreInitialDevice({ id, signingKey, snapshot }) {
  const client = runtime.DirectDevice.restore_device(id, signingKey, snapshot);
  assert.deepEqual(client.signing_key(), signingKey);
  return { id, client, signingKey };
}

function addPreparedDevice({ index, restore, preparation }) {
  const { roster, roles, identities, retained } = preparation;
  const entry = restore
    ? restoreInitialDevice(restore[index])
    : createInitialDevice();
  try {
    roster.add_device(entry.id, entry.signingKey);
    if (renewing && !restore) {
      identities.push({
        id: entry.id,
        signingKey: entry.signingKey,
        snapshot: entry.client.export_device_for_sealing(),
      });
    }
    const keyPackage = index > 0 ? entry.client.key_package() : null;
    if (keyPackage) roster.set_key_package(entry.id, keyPackage);
    if (retained.has(index)) roles.set(index, entry);
    return keyPackage?.length ?? 0;
  } finally {
    if (!roles.has(index)) entry.client.free();
  }
}

function prepareRoster({ size, restore }) {
  const preparation = {
    roster: new runtime.ConversationRoster(),
    roles: new Map(),
    identities: [],
    retained: new Set([0, size - 2, size - 1]),
  };
  let keyPackageBytes = 0;
  try {
    for (let index = 0; index < size; index++)
      keyPackageBytes += addPreparedDevice({
        index,
        restore,
        preparation,
      });
    return { ...preparation, keyPackageBytes };
  } catch (error) {
    dispose(preparation);
    throw error;
  }
}

function dispose({ roster, roles, identities }) {
  roster.free();
  for (const { client } of roles.values()) client.free();
  for (const { snapshot } of identities) snapshot.fill(0);
}

function verifyMessage({ client, id, signingKey }, receiver) {
  const packet = client.send(appMessage);
  assert.deepEqual(
    receiver.client.receive_from(packet, id, signingKey),
    appMessage,
  );
  return packet.length;
}

function measureCheckpoint(receiver, roster, sender) {
  const group = receiver.client.session_id();
  const started = performance.now();
  let snapshot;
  try {
    snapshot = receiver.client.export_conversation_for_sealing(roster);
  } catch (error) {
    if (error instanceof Error && error.message === 'OpenMLS snapshot size')
      return { checkpointLimitExceeded: true, checkpointRestored: false };
    throw error;
  }
  const checkpointMs = performance.now() - started;
  try {
    const resumed = runtime.DirectDevice.restore_conversation(
      receiver.id,
      group,
      snapshot,
      roster,
    );
    try {
      assert.deepEqual(resumed.session_id(), group);
      verifyMessage({ ...receiver, client: resumed }, sender);
      return {
        snapshotBytes: snapshot.length,
        checkpointMs,
        restoreRoundTripMs: performance.now() - started - checkpointMs,
        checkpointRestored: true,
      };
    } finally {
      resumed.free();
    }
  } finally {
    snapshot.fill(0);
  }
}

function measureRenewal(initial) {
  const revoked = initial.roles.get(count - 1);
  const oldGroup = revoked.client.session_id();
  const started = performance.now();
  const replacement = prepareRoster({
    size: count - 1,
    restore: initial.identities,
  });
  try {
    const sender = replacement.roles.get(0);
    const receiver = replacement.roles.get(count - 2);
    const welcome = sender.client.start_conversation(
      sender.id,
      replacement.roster,
    );
    receiver.client.join_conversation(welcome, sender.id, replacement.roster);
    assert.notDeepEqual(sender.client.session_id(), oldGroup);
    const packet = sender.client.send(appMessage);
    assert.throws(() =>
      revoked.client.receive_from(packet, sender.id, sender.signingKey),
    );
    assert.deepEqual(
      receiver.client.receive_from(packet, sender.id, sender.signingKey),
      appMessage,
    );
    return {
      replacementWelcomeBytes: welcome.length,
      replacementRoundTripMs: performance.now() - started,
      excludedDeviceRejected: true,
    };
  } finally {
    dispose(replacement);
  }
}

const began = performance.now();
const initial = prepareRoster({ size: count });
const rosterMs = performance.now() - began;
try {
  const sender = initial.roles.get(0);
  const recipient = initial.roles.get(Math.max(1, count - 2));
  const revoked = initial.roles.get(count - 1);
  const startOpening = performance.now();
  const welcome = sender.client.start_conversation(sender.id, initial.roster);
  const openingMs = performance.now() - startOpening;
  const startJoining = performance.now();
  recipient.client.join_conversation(welcome, sender.id, initial.roster);
  const joinMs = performance.now() - startJoining;
  const appPacketBytes = verifyMessage(sender, recipient);
  const replyBytes = verifyMessage(recipient, sender);
  const checkpoint = measureCheckpoint(recipient, initial.roster, sender);
  log(
    JSON.stringify({
      members,
      devicesEach,
      devices: count,
      keyPackageBytes: initial.keyPackageBytes,
      welcomeBytes: welcome.length,
      welcomeBase64Bytes: 4 * Math.ceil(welcome.length / 3),
      appPacketBytes,
      replyBytes,
      rosterMs,
      openingMs,
      joinMs,
      ...checkpoint,
      residentBytes: memoryUsage.rss(),
      ...(renewing ? renewalEvidence() : {}),
    }),
  );

  function renewalEvidence() {
    revoked.client.join_conversation(welcome, sender.id, initial.roster);
    return measureRenewal(initial);
  }
} finally {
  dispose(initial);
}
