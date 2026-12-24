/* global crypto, TextEncoder, TextDecoder, URL, document, location */

import init from './openmls-pilot.js';
import {
  createDevices,
  digest,
  hex,
  openDevice,
  sealCheckpoint,
  withRestoredDevices,
} from './checkpoint.mjs';
import { commitCheckpoint, readCheckpoint } from './session-store.mjs';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const queuedText = 'Queued before the Android process stopped';

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function expectRejection(operation, matches) {
  try {
    const unexpected = await operation();
    unexpected?.free?.();
  } catch (error) {
    if (matches(error)) return;
    throw error;
  }
  throw new Error('Expected the operation to be rejected');
}

function receive(device, packet, expected) {
  assert(
    decoder.decode(device.receive(packet)) === expected,
    'Delivered text differed',
  );
}

function exchange(from, to, text) {
  const packet = from.send(encoder.encode(text));
  receive(to, packet, text);
  return packet;
}

async function enroll() {
  assert(!(await readCheckpoint()), 'The session test requires a fresh store');
  const endpoints = createDevices();
  const { alice, bob } = endpoints;
  try {
    const group = alice.session_id();
    assert(hex(bob.session_id()) === hex(group), 'Initial group differed');
    const alicePacket = exchange(alice, bob, 'Initial synthetic message');
    const bobPacket = exchange(bob, alice, 'Initial synthetic reply');
    const pending = alice.send(encoder.encode(queuedText));
    const key = await crypto.subtle.generateKey(
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    );
    const proof = {
      aliceKey: await digest(alice.signing_key()),
      bobKey: await digest(bob.signing_key()),
      alicePacket,
      bobPacket,
      pendingDigest: await digest(pending),
    };
    const checkpoint = await sealCheckpoint(
      { key, group, revision: 0 },
      endpoints,
      { pending, proof },
    );
    await commitCheckpoint(0, checkpoint);
    return {
      firstExchangePassed: true,
      stateAndPendingCommitted: true,
      pendingBytes: pending.length,
    };
  } finally {
    alice.free();
    bob.free();
  }
}

async function assertSameSession(record, { alice, bob }) {
  assert(
    hex(alice.session_id()) === hex(record.group),
    'Sender group differed',
  );
  assert(
    hex(bob.session_id()) === hex(record.group),
    'Receiver group differed',
  );
  assert(
    (await digest(alice.signing_key())) === record.proof.aliceKey,
    'Sender identity changed',
  );
  assert(
    (await digest(bob.signing_key())) === record.proof.bobKey,
    'Receiver identity changed',
  );
}

async function checkCheckpointProtection(record) {
  assert(
    !record.key.extractable,
    'The persisted wrapping key became extractable',
  );
  await expectRejection(
    () => crypto.subtle.exportKey('raw', record.key),
    (error) => error.name === 'InvalidAccessError',
  );
  const decryptFailed = (error) => error.name === 'OperationError';
  await expectRejection(
    () => openDevice(record, 'alice', 'synthetic-substitute'),
    decryptFailed,
  );
  const ciphertext = record.envelopes.alice.ciphertext.slice(0);
  new Uint8Array(ciphertext)[0] ^= 1;
  const envelopes = {
    ...record.envelopes,
    alice: { ...record.envelopes.alice, ciphertext },
  };
  await expectRejection(
    () => openDevice({ ...record, envelopes }, 'alice'),
    decryptFailed,
  );
  const pending = record.pending.slice();
  pending[0] ^= 1;
  await expectRejection(
    () => openDevice({ ...record, pending }, 'alice'),
    decryptFailed,
  );
}

function expectReplayRejection(device, packet) {
  return expectRejection(
    () => device.receive(packet),
    (error) => error.message === 'OpenMLS direct authentication or replay',
  );
}

async function commitOnce(expectedRevision, checkpoint) {
  const attempts = await Promise.allSettled([
    commitCheckpoint(expectedRevision, checkpoint),
    commitCheckpoint(expectedRevision, checkpoint),
  ]);
  const successes = attempts.filter((result) => result.status === 'fulfilled');
  const failures = attempts.filter((result) => result.status === 'rejected');
  assert(
    successes.length === 1 &&
      failures[0]?.reason?.message === 'Stale session checkpoint',
    'Concurrent writes did not reject the stale checkpoint',
  );
}

async function resume() {
  const record = await readCheckpoint();
  assert(
    record?.revision === 1 && record.pending,
    'Missing durable session and pending packet',
  );
  await checkCheckpointProtection(record);
  return withRestoredDevices(record, async (endpoints) => {
    const { alice, bob } = endpoints;
    await assertSameSession(record, endpoints);
    await expectReplayRejection(bob, record.proof.alicePacket);
    await expectReplayRejection(alice, record.proof.bobPacket);
    assert(
      (await digest(record.pending)) === record.proof.pendingDigest,
      'Pending packet bytes changed',
    );
    receive(bob, record.pending, queuedText);
    exchange(alice, bob, 'A new message after the first restart');
    const reply = exchange(bob, alice, 'A new reply after the first restart');
    const proof = {
      ...record.proof,
      alicePacket: record.pending,
      bobPacket: reply,
    };
    const checkpoint = await sealCheckpoint(record, endpoints, {
      pending: null,
      proof,
    });
    await commitOnce(record.revision, checkpoint);
    return {
      originalGroupAndSigningKeys: true,
      originalPendingPacketDelivered: true,
      newExchangePassed: true,
      priorReplayRejected: true,
      wrongScopeAndTamperingRejected: true,
      wrappingKeyNonExportable: true,
      concurrentStaleWriteRejected: true,
    };
  });
}

async function verify() {
  const record = await readCheckpoint();
  assert(
    record?.revision === 2 && record.pending === null,
    'Pending completion was not durable',
  );
  return withRestoredDevices(record, async (endpoints) => {
    const { alice, bob } = endpoints;
    await assertSameSession(record, endpoints);
    await expectReplayRejection(bob, record.proof.alicePacket);
    await expectReplayRejection(alice, record.proof.bobPacket);
    const alicePacket = exchange(
      alice,
      bob,
      'A new message after the second restart',
    );
    const bobPacket = exchange(
      bob,
      alice,
      'A new reply after the second restart',
    );
    const proof = { ...record.proof, alicePacket, bobPacket };
    const checkpoint = await sealCheckpoint(record, endpoints, {
      pending: null,
      proof,
    });
    await commitCheckpoint(record.revision, checkpoint);
    return {
      originalGroupAndSigningKeys: true,
      completedPendingWasNotRequeued: true,
      deliveredPacketsRejectedOnReplay: true,
      newExchangePassed: true,
    };
  });
}

const output = document.querySelector('output');
const phases = new Map([
  ['enroll', enroll],
  ['resume', resume],
  ['verify', verify],
]);
try {
  const phase = phases.get(new URL(location.href).searchParams.get('phase'));
  assert(phase, 'Unknown session phase');
  await init();
  output.textContent = JSON.stringify(await phase());
  output.dataset.status = 'passed';
} catch (error) {
  output.textContent = error.message;
  output.dataset.status = 'failed';
}
