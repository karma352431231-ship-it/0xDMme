/* global crypto, TextEncoder */

import { DirectDevice } from './openmls-pilot.js';

const encoder = new TextEncoder();
const ROLES = { alice: 'synthetic-alice', bob: 'synthetic-bob' };

export function hex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join(
    '',
  );
}

export async function digest(bytes) {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
}

async function cipherParameters(record, deviceId, iv) {
  const additionalData = encoder.encode(
    JSON.stringify([
      '0xdmme-openmls-session-probe-v1',
      hex(record.group),
      deviceId,
      record.revision,
      record.pending ? await digest(record.pending) : null,
    ]),
  );
  return { name: 'AES-GCM', iv, additionalData };
}

export async function sealDevice(record, deviceId, device) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const parameters = await cipherParameters(record, deviceId, iv);
  const bytes = device.export_session_for_sealing();
  try {
    const ciphertext = await crypto.subtle.encrypt(
      parameters,
      record.key,
      bytes,
    );
    return { iv, ciphertext };
  } finally {
    bytes.fill(0);
  }
}

export async function openDevice(record, role, deviceId = ROLES[role]) {
  return openSealedDevice(record, deviceId, record.envelopes[role]);
}

export async function openSealedDevice(record, deviceId, { iv, ciphertext }) {
  const parameters = await cipherParameters(record, deviceId, iv);
  const bytes = new Uint8Array(
    await crypto.subtle.decrypt(parameters, record.key, ciphertext),
  );
  try {
    return DirectDevice.restore_sealed_session(deviceId, record.group, bytes);
  } finally {
    bytes.fill(0);
  }
}

export async function withRestoredDevices(record, operation) {
  const alice = await openDevice(record, 'alice');
  let bob;
  try {
    bob = await openDevice(record, 'bob');
    return await operation({ alice, bob });
  } finally {
    alice.free();
    bob?.free();
  }
}

export function createDevices() {
  const alice = new DirectDevice(ROLES.alice);
  let bob;
  try {
    bob = new DirectDevice(ROLES.bob);
    const welcome = alice.start(
      bob.key_package(),
      ROLES.bob,
      bob.signing_key(),
    );
    bob.join(welcome, ROLES.alice, alice.signing_key());
    return { alice, bob };
  } catch (error) {
    alice.free();
    bob?.free();
    throw error;
  }
}

export async function sealCheckpoint(
  current,
  { alice, bob },
  { pending, proof },
) {
  const next = {
    key: current.key,
    group: current.group,
    revision: current.revision + 1,
    pending,
    proof,
  };
  const aliceEnvelope = await sealDevice(next, ROLES.alice, alice);
  const bobEnvelope = await sealDevice(next, ROLES.bob, bob);
  return { ...next, envelopes: { alice: aliceEnvelope, bob: bobEnvelope } };
}
