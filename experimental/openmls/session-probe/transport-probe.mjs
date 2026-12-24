/* global AbortSignal, crypto, document, fetch, isSecureContext, TextDecoder, TextEncoder */

import { archiveDirectText } from '../../../src/client/openmls-pilot/archive.ts';
import {
  decryptDirectText,
  directScope,
  encryptDirectText,
  encryptFirstText,
} from '../../../src/client/openmls-pilot/direct.ts';
import {
  decodePilotMessage,
  encodePilotDelivery,
} from '../../../src/client/openmls-pilot/transport.ts';
import { base64, encode } from '../../../src/shared/account/index.ts';
import {
  deliveryStatement,
  pilotPacket,
  pilotPath,
  pilotPublicationHash,
} from '../../../src/shared/openmls-pilot/index.ts';
import { digest, hex, openSealedDevice, sealDevice } from './checkpoint.mjs';
import init, * as runtime from './openmls-pilot.js';
import { commitCheckpoint, readCheckpoint } from './session-store.mjs';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
let enrollment;

function requireValue(value, message) {
  if (!value) throw new Error(message);
  return value;
}

async function register(config) {
  if (enrollment || (await readCheckpoint()))
    throw new Error('Expected an empty test client');
  const device = new runtime.DirectDevice(config.local.deviceId);
  enrollment = { config, device };
  return encode(device.signing_key());
}

async function save(record, device, pending) {
  const next = { ...record, pending, revision: record.revision + 1 };
  next.envelope = await sealDevice(next, next.config.local.deviceId, device);
  await commitCheckpoint(record.revision, next);
  return next;
}

async function open(record) {
  return openSealedDevice(
    record,
    record.config.local.deviceId,
    record.envelope,
  );
}

function peer(config) {
  return { ...config.peer, signingKey: base64(config.peer.signingKey, 1312) };
}

async function prepareRequest(input, device, config) {
  const recipient = peer(config);
  const scope = directScope(input.id, config.local, recipient);
  const message = { device, scope, text: input.text };
  const delivery = input.keyPackage
    ? encryptFirstText({
        ...message,
        recipient,
        keyPackage: base64(input.keyPackage, 48 * 1024),
      })
    : encryptDirectText(message);
  const archive = await archiveDirectText({
    runtime,
    sender: device,
    recipientKey: base64(config.peerArchiveKey, 2048),
    scope,
    text: input.text,
  });
  const publication = {
    packet: encodePilotDelivery(delivery, archive),
    senderDirectory: config.localDirectory,
    recipientDirectory: config.peerDirectory,
  };
  const hash = await pilotPublicationHash(publication);
  const signature = encode(device.sign_statement(deliveryStatement(hash)));
  const pending = encoder.encode(
    JSON.stringify({ operation: 'publish', publication, signature }),
  );
  return { pending, hash };
}

async function queue(input) {
  const previous = await readCheckpoint();
  if (previous?.pending)
    throw new Error('An outgoing publication is already pending');
  const config = requireValue(
    previous?.config ?? enrollment?.config,
    'Missing test client configuration',
  );
  const device = previous
    ? await open(previous)
    : requireValue(enrollment?.device, 'Missing new device');
  try {
    const { pending, hash } = await prepareRequest(input, device, config);
    const record = previous ?? {
      config,
      group: device.session_id(),
      revision: 0,
      key: await crypto.subtle.generateKey(
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt'],
      ),
    };
    await save(record, device, pending);
    return {
      hash,
      requestDigest: await digest(pending),
      group: hex(record.group),
    };
  } finally {
    device.free();
    enrollment = undefined;
  }
}

async function request(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    credentials: 'same-origin',
    signal: AbortSignal.timeout(25000),
  });
  if (!response.ok)
    throw new Error(`Test transport rejected request (${response.status})`);
  return response.json();
}

function post(config, body) {
  return request(pilotPath, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-hash-talk-csrf': config.csrf,
    },
    body,
  });
}

function accountPost(operation, data) {
  return request(`/api/account/${operation}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(data),
  });
}

function challenge(address, deviceId) {
  return accountPost('challenge', {
    address,
    deviceId,
    ecosystem: 'evm',
    chainId: 1,
  });
}

function login(id, signature) {
  return accountPost('login', { id, signature });
}

function session() {
  return request('/api/account/session');
}

async function publish() {
  const record = requireValue(
    await readCheckpoint(),
    'Missing device checkpoint',
  );
  const pending = requireValue(
    record.pending,
    'Missing pending signed request',
  );
  const device = await open(record);
  try {
    const body = decoder.decode(pending);
    const result = await post(record.config, body);
    const hash = await pilotPublicationHash(JSON.parse(body).publication);
    if (result.hash !== hash)
      throw new Error('The server returned a different publication receipt');
    await save(record, device, null);
    return result;
  } finally {
    device.free();
  }
}

async function inspect() {
  const record = requireValue(
    await readCheckpoint(),
    'Missing device checkpoint',
  );
  const device = await open(record);
  try {
    return {
      group: hex(device.session_id()),
      signingKey: encode(device.signing_key()),
      pendingDigest: record.pending ? await digest(record.pending) : null,
    };
  } finally {
    device.free();
  }
}

async function receiveReply(id, hash, expectedText) {
  const record = requireValue(
    await readCheckpoint(),
    'Missing device checkpoint',
  );
  if (record.pending) throw new Error('Complete the pending publication first');
  const { config } = record;
  const receipt = { id, directory: config.localDirectory };
  const packet = pilotPacket(
    await post(config, JSON.stringify({ ...receipt, operation: 'delivery' })),
  );
  if (packet.welcome !== null || packet.scope.id !== id)
    throw new Error('Expected an ongoing session message');
  const device = await open(record);
  try {
    const text = decryptDirectText({
      device,
      delivery: decodePilotMessage(packet),
      sender: peer(config),
      recipient: config.local,
    });
    if (text !== expectedText) throw new Error('The delivered reply differed');
    await save(record, device, null);
    const acknowledgment = await post(
      config,
      JSON.stringify({ ...receipt, operation: 'acknowledge', hash }),
    );
    return acknowledgment.status === 'received';
  } finally {
    device.free();
  }
}

const output = document.querySelector('output');
try {
  requireValue(isSecureContext, 'The test client requires a secure context');
  await init();
  globalThis.pilot = {
    challenge,
    login,
    session,
    register,
    queue,
    publish,
    inspect,
    receiveReply,
  };
  output.dataset.status = 'ready';
} catch (error) {
  output.textContent = error.message;
  output.dataset.status = 'failed';
}
