/* global crypto, CryptoKey, TextEncoder */

import {
  openingRoster,
  resumeLiveConversation,
} from '../../../src/client/openmls-pilot/live-delivery.ts';
import { encode, keys, object } from '../../../src/shared/account/index.ts';
import { canonical, digest } from '../../../src/shared/devices/index.ts';
import { pilotBodyLimit } from '../../../src/shared/openmls-pilot/index.ts';
import {
  matchesLiveAudience,
  protectedDeliveryHash,
  protectedPublication,
} from '../../../src/shared/openmls-pilot/protected-delivery.ts';
import { createCheckpointStore } from './session-store.mjs';

const store = createCheckpointStore('0xdmme-synthetic-openmls-protected-v3');
const encoder = new TextEncoder();
const maxSealedSnapshotBytes = 3 * 1024 * 1024 + 16;

function sameDevice(a, b) {
  return a.accountId === b.accountId && a.deviceId === b.deviceId;
}

function pendingManifest(body) {
  if (typeof body !== 'string' || encoder.encode(body).length > pilotBodyLimit)
    throw new Error('Invalid experimental pending publication size.');
  const payload = object(JSON.parse(body));
  keys(payload, ['operation', 'publication']);
  if (payload['operation'] !== 'publish-protected')
    throw new Error('Invalid experimental pending operation.');
  return protectedPublication(payload['publication']).manifest;
}

async function pendingReceipt(body, opening, local) {
  if (body === null) return null;
  const manifest = pendingManifest(body);
  if (
    manifest.version !== 3 ||
    manifest.opening.id !== opening.manifest.scope.id ||
    manifest.opening.hash !== opening.hash ||
    !matchesLiveAudience(opening.manifest, manifest) ||
    manifest.scope.senderAccount !== local.accountId ||
    manifest.scope.senderDevice !== local.deviceId
  )
    throw new Error('Experimental pending publication scope mismatch.');
  return protectedDeliveryHash(manifest);
}

async function sealParameters(record) {
  const additionalData = encoder.encode(
    canonical([
      '0xDMme protected conversation checkpoint v1',
      record.local,
      encode(record.group),
      record.opening.hash,
      record.opening.manifest,
      record.revision,
      record.pending === null ? null : await digest(record.pending),
    ]),
  );
  return { name: 'AES-GCM', iv: record.iv, additionalData };
}

function wrappingKey(key) {
  return (
    key instanceof CryptoKey &&
    key.type === 'secret' &&
    !key.extractable &&
    key.algorithm.name === 'AES-GCM' &&
    key.algorithm.length === 256 &&
    key.usages.includes('encrypt') &&
    key.usages.includes('decrypt')
  );
}

function validSeal(record) {
  const { group, iv, ciphertext, key } = record;
  return (
    group instanceof Uint8Array &&
    group.length === 16 &&
    iv instanceof Uint8Array &&
    iv.length === 12 &&
    ciphertext instanceof ArrayBuffer &&
    ciphertext.byteLength >= 17 &&
    ciphertext.byteLength <= maxSealedSnapshotBytes &&
    wrappingKey(key)
  );
}

function assertCheckpoint(record, local) {
  if (
    !record?.local ||
    !sameDevice(record.local, local) ||
    !Number.isSafeInteger(record.revision) ||
    record.revision < 1 ||
    !validSeal(record)
  )
    throw new Error('Experimental protected checkpoint unavailable.');
}

export function saveProtectedCheckpoint(input) {
  const { current, local } = input;
  if (current && !sameDevice(current.local, local))
    throw new Error('Experimental protected checkpoint device mismatch.');
  if (current && current.pending !== null)
    throw new Error(
      'Finish the pending protected publication before advancing MLS.',
    );
  return commitSnapshot(input);
}

async function commitSnapshot({
  runtime,
  device,
  session,
  local,
  current,
  pending,
}) {
  const opening = session.openingForCheckpoint();
  await pendingReceipt(pending, opening, local);
  const record = {
    local: { accountId: local.accountId, deviceId: local.deviceId },
    opening,
    group: device.session_id(),
    revision: (current?.revision ?? 0) + 1,
    key:
      current?.key ??
      (await crypto.subtle.generateKey(
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt'],
      )),
    iv: crypto.getRandomValues(new Uint8Array(12)),
    pending,
  };
  const parameters = await sealParameters(record);
  const roster = openingRoster(runtime, opening.manifest);
  try {
    const bytes = device.export_conversation_for_sealing(roster);
    try {
      record.ciphertext = await crypto.subtle.encrypt(
        parameters,
        record.key,
        bytes,
      );
    } finally {
      bytes.fill(0);
    }
  } finally {
    roster.free();
  }
  await store.commitCheckpoint(record.revision - 1, record);
  return record;
}

async function openSnapshot(runtime, record) {
  const parameters = await sealParameters(record);
  const bytes = new Uint8Array(
    await crypto.subtle.decrypt(parameters, record.key, record.ciphertext),
  );
  let roster;
  try {
    roster = openingRoster(runtime, record.opening.manifest);
    return runtime.DirectDevice.restore_conversation(
      record.local.deviceId,
      record.group,
      bytes,
      roster,
    );
  } finally {
    bytes.fill(0);
    roster?.free();
  }
}

export async function restoreProtectedCheckpoint(runtime, local) {
  const record = await store.readCheckpoint();
  assertCheckpoint(record, local);
  const device = await openSnapshot(runtime, record);
  try {
    const session = await resumeLiveConversation({
      runtime,
      device,
      local,
      opening: record.opening,
    });
    const hash = await pendingReceipt(record.pending, record.opening, local);
    return { record, device, session, hash };
  } catch (error) {
    device.free();
    throw error;
  }
}

export async function completeProtectedCheckpoint({
  runtime,
  current,
  session,
  device,
  receipt,
}) {
  const hash = await pendingReceipt(
    current.pending,
    current.opening,
    current.local,
  );
  if (hash === null || hash !== receipt)
    throw new Error('Experimental protected publication receipt mismatch.');
  return commitSnapshot({
    runtime,
    session,
    device,
    local: current.local,
    current,
    pending: null,
  });
}
