import assert from 'node:assert/strict';
import { log } from 'node:console';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { argv } from 'node:process';
import { URL } from 'node:url';
import { TextEncoder } from 'node:util';

const evidence = new URL('../../.local/openmls-pilot/', import.meta.url);
const snapshots = argv.includes('--snapshots');
const assets = snapshots
  ? new URL('../../.local/openmls-conversation/assets/', import.meta.url)
  : new URL('assets/', evidence);
const runtime = await import(new URL('openmls-pilot.js', assets).href);
await runtime.default({
  module_or_path: await readFile(new URL('openmls-pilot_bg.wasm', assets)),
});

const encoder = new TextEncoder();

function device() {
  const id = randomUUID();
  const client = new runtime.DirectDevice(id);
  return { id, client, key: client.signing_key() };
}

function authorize(devices, { packages = false } = {}) {
  const roster = new runtime.ConversationRoster();
  try {
    for (const entry of devices) {
      roster.add_device(entry.id, entry.key);
      if (packages)
        roster.set_key_package(entry.id, entry.client.key_package());
    }
    return roster;
  } catch (error) {
    roster.free();
    throw error;
  }
}

function exactRosterIsRequired() {
  const devices = Array.from({ length: 4 }, device);
  const roster = authorize(devices, { packages: true });
  const approved = authorize(devices.slice(0, 3));
  try {
    const [inviter, guest, other] = devices;
    assert.throws(
      () => approved.add_device(guest.id, other.key),
      /duplicate or oversized roster/u,
    );
    assert.throws(
      () => approved.add_device(randomUUID(), guest.key),
      /duplicate or oversized roster/u,
    );
    assert.throws(
      () => inviter.client.start_conversation(inviter.id, approved),
      /key package missing/u,
    );
    const welcome = inviter.client.start_conversation(inviter.id, roster);
    assert.throws(
      () => guest.client.join_conversation(welcome, inviter.id, approved),
      /unknown roster device/u,
    );
  } finally {
    roster.free();
    approved.free();
    for (const entry of devices) entry.client.free();
  }
}

function assertApplicationTraffic(devices) {
  for (const sender of devices) {
    const text = encoder.encode('Synthetic text from an authorized device');
    const ciphertext = sender.client.send(text);
    for (const receiver of devices) {
      if (receiver === sender) continue;
      assert.deepEqual(
        receiver.client.receive_from(ciphertext, sender.id, sender.key),
        text,
      );
    }
  }
}

function assertRestoredMembers(devices, roster) {
  const [inviter, receiver] = devices;
  const group = receiver.client.session_id();
  const snapshot = receiver.client.export_conversation_for_sealing(roster);
  const changed = authorize(devices.slice(0, -1));
  let resumed;
  try {
    assert.throws(
      () =>
        runtime.DirectDevice.restore_conversation(
          receiver.id,
          group,
          snapshot,
          changed,
        ),
      /unknown roster device/u,
    );
    resumed = runtime.DirectDevice.restore_conversation(
      receiver.id,
      group,
      snapshot,
      roster,
    );
    assert.deepEqual(resumed.session_id(), group);
    assert.deepEqual(resumed.signing_key(), receiver.key);
    const text = encoder.encode(
      'Synthetic message after restoring the same roster',
    );
    const wire = inviter.client.send(text);
    assert.deepEqual(resumed.receive_from(wire, inviter.id, inviter.key), text);
    assert.throws(
      () => resumed.receive_from(wire, inviter.id, inviter.key),
      /authentication or replay/u,
    );
    return snapshot.length;
  } finally {
    resumed?.free();
    changed.free();
    snapshot.fill(0);
  }
}

function sampleRoster(count, everySender) {
  const devices = Array.from({ length: count }, device);
  const roster = authorize(devices, { packages: true });
  const outsider = device();
  try {
    const [inviter, receiver, another] = devices;
    const welcome = inviter.client.start_conversation(inviter.id, roster);
    assert.throws(
      () => outsider.client.join_conversation(welcome, inviter.id, roster),
      /Welcome verification/u,
    );
    for (const guest of devices.slice(1))
      guest.client.join_conversation(welcome, inviter.id, roster);
    if (everySender) {
      assertApplicationTraffic(devices);
      const misleading = inviter.client.send(
        encoder.encode('Synthetic misattributed ciphertext'),
      );
      assert.throws(
        () => receiver.client.receive_from(misleading, another.id, another.key),
        /authorized device/u,
      );
    }
    const text = encoder.encode(
      'Synthetic message to the full authorized roster',
    );
    const packet = inviter.client.send(text);
    for (const guest of devices.slice(1)) {
      assert.deepEqual(
        guest.client.receive_from(packet, inviter.id, inviter.key),
        text,
      );
    }
    assert.throws(
      () => receiver.client.receive_from(packet, inviter.id, inviter.key),
      /authentication or replay/u,
    );
    const snapshot = snapshots
      ? { snapshotBytes: assertRestoredMembers(devices, roster) }
      : {};
    return {
      ...snapshot,
      devices: devices.length,
      welcomeBytes: welcome.length,
      applicationBytes: packet.length,
    };
  } finally {
    roster.free();
    outsider.client.free();
    for (const entry of devices) entry.client.free();
  }
}

exactRosterIsRequired();
const ordinary = sampleRoster(4, true);
const maximum = sampleRoster(64, false);
const result = {
  exactRosterRequired: true,
  outsiderRefused: true,
  senderSubstitutionAndReplayRefused: true,
  everyOrdinaryDeviceSentAndReceived: true,
  ordinary,
  maximum,
  ...(snapshots ? { restoredExactRosterAndRefusedChangedRoster: true } : {}),
};
await writeFile(
  new URL(
    snapshots
      ? 'conversation-roster-snapshot-result.json'
      : 'conversation-roster-result.json',
    evidence,
  ),
  `${JSON.stringify(result, null, 2)}\n`,
);
// Keep process output limited to aggregate, synthetic observations.
log(
  `OpenMLS delivered to ${ordinary.devices} and ${maximum.devices} authorized-device rosters.`,
);
