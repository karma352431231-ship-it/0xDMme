import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { TextDecoder } from 'node:util';
import {
  AccountError,
  base64,
  encode,
} from '../../src/shared/account/index.ts';
import {
  partLimit,
  verifyAttachmentPart,
} from '../../src/shared/attachments/index.ts';
import { pilotBodyLimit } from '../../src/shared/openmls-pilot/index.ts';
import { bytesHash } from '../../src/shared/vault/index.ts';
import { localStageServer } from './stage-parts-http.mjs';
import { signStage, stagePart, verifyStage } from './stage-parts-format.mjs';

const kinds = ['commit', 'welcome'];
const decoder = new TextDecoder('utf-8', { fatal: true });

async function boundedResponse(response) {
  assert.ok(response.body);
  const chunks = [];
  let bytes = 0;
  for await (const part of response.body) {
    bytes += part.byteLength;
    assert.ok(bytes <= pilotBodyLimit);
    chunks.push(part);
  }
  return {
    bytes,
    value: JSON.parse(decoder.decode(Buffer.concat(chunks, bytes))),
  };
}

class StageRequests {
  #server;
  #largestRequest = 0;
  #largestResponse = 0;
  #requests = 0;

  constructor(server) {
    this.#server = server;
  }

  async post(role, input, oversized = false) {
    const body = JSON.stringify(input);
    const bytes = Buffer.byteLength(body);
    if (!oversized) {
      assert.ok(bytes <= pilotBodyLimit);
      this.#largestRequest = Math.max(this.#largestRequest, bytes);
      this.#requests++;
    }
    const response = await globalThis.fetch(this.#server.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: this.#server.tokens[role] ?? '',
      },
      body,
      signal: globalThis.AbortSignal.timeout(10_000),
    });
    const { bytes: received, value } = await boundedResponse(response);
    this.#largestResponse = Math.max(this.#largestResponse, received);
    if (!response.ok) throw new AccountError(response.status, value.error);
    return value;
  }

  evidence() {
    return {
      largestPartRequestBytes: this.#largestRequest,
      largestPartResponseBytes: this.#largestResponse,
      boundedRequests: this.#requests,
    };
  }
}

function partRequest(id, name, index, bytes) {
  return { operation: 'put', id, name, index, payload: encode(bytes) };
}

function corrupt(bytes) {
  const copy = Uint8Array.from(bytes);
  copy[0] ^= 1;
  return copy;
}

async function checkIncompleteStage(requests, proof, first) {
  const { id, manifest } = proof;
  const changed = {
    ...proof,
    manifest: { ...manifest, stage: manifest.stage + 1 },
  };
  await assert.rejects(
    requests.post('writer', { operation: 'reserve', proof: changed }),
    { status: 400 },
  );
  await assert.rejects(requests.post('writer', { operation: 'confirm', id }), {
    status: 409,
  });
  await assert.rejects(requests.post('reader', { operation: 'manifest', id }), {
    status: 404,
  });
  await assert.rejects(
    requests.post('reader', {
      operation: 'read',
      id,
      name: 'welcome',
      index: 0,
    }),
    { status: 404 },
  );
  await assert.rejects(
    requests.post('writer', partRequest(id, 'welcome', 0, corrupt(first))),
    { status: 400 },
  );
}

async function checkInterruptedUpload({ requests, server, proof, bytes }) {
  const { id, manifest } = proof;
  const request = partRequest(id, 'welcome', 0, stagePart(bytes, 0));
  server.dropNextWelcomeReply(id, 0);
  await assert.rejects(requests.post('writer', request), TypeError);
  const confirmed = await requests.post('writer', {
    operation: 'progress',
    id,
  });
  assert.deepEqual(confirmed.welcome, [0]);
  await assert.rejects(requests.post('writer', { operation: 'confirm', id }), {
    status: 409,
  });
  assert.deepEqual(await requests.post('writer', request), {
    index: 0,
    hash: manifest.welcome.parts[0].hash,
  });
  assert.deepEqual(
    await requests.post('writer', { operation: 'reserve', proof }),
    confirmed,
  );
  return confirmed;
}

async function uploadMissing(requests, { proof, name, bytes, confirmed }) {
  const ref = proof.manifest[name];
  const received = new Set(confirmed);
  for (const [index, part] of ref.parts.entries()) {
    if (received.has(index)) continue;
    const result = await requests.post(
      'writer',
      partRequest(proof.id, name, index, stagePart(bytes, index)),
    );
    assert.deepEqual(result, { index, hash: part.hash });
  }
}

async function receiveObject(ref, part) {
  const object = new Uint8Array(ref.bytes);
  for (const index of ref.parts.keys()) {
    const bytes = await part(index);
    await verifyAttachmentPart(ref, index, bytes);
    object.set(bytes, index * partLimit);
  }
  assert.equal(
    await bytesHash(object),
    ref.hash,
    'Reassembled object digest changed.',
  );
  return object;
}

function getPart(requests, id, name) {
  return async (index) => {
    const result = await requests.post('reader', {
      operation: 'read',
      id,
      name,
      index,
    });
    return base64(result.payload, partLimit);
  };
}

async function readStage(requests, proof, verify, exercising) {
  const { id, manifest } = await verifyStage(
    await requests.post('reader', { operation: 'manifest', id: proof.id }),
    verify,
  );
  assert.equal(id, proof.id);
  const readWelcome = getPart(requests, id, 'welcome');
  if (exercising) {
    await assert.rejects(
      requests.post('outside', { operation: 'manifest', id }),
      { status: 404 },
    );
    await assert.rejects(
      receiveObject(manifest.welcome, async (index) =>
        corrupt(await readWelcome(index)),
      ),
      { status: 400 },
    );
  }
  const commit = await receiveObject(
    manifest.commit,
    getPart(requests, id, 'commit'),
  );
  const welcome = await receiveObject(manifest.welcome, readWelcome);
  return { commit, welcome };
}

async function confirmStage(requests, id, exercising) {
  const payload = { operation: 'confirm', id };
  const receipt = await requests.post('writer', payload);
  assert.equal(receipt.id, id);
  assert.equal(receipt.accepted, true);
  if (exercising)
    assert.deepEqual(await requests.post('writer', payload), receipt);
}

export async function openStagePartsProbe({ groupId, sign, verify }) {
  const group = encode(groupId);
  const server = await localStageServer({ group, verify });
  const requests = new StageRequests(server);
  let previous = null;
  let largestStageParts = 0;
  let rejectedOversized = false;
  return {
    async transfer({ stage, commit, welcome, originalRequestBytes }) {
      const exercising = stage === 2;
      if (originalRequestBytes > pilotBodyLimit && !rejectedOversized) {
        const raw = {
          operation: 'group-admission-probe',
          group,
          stage,
          commit: encode(commit),
          welcome: encode(welcome),
        };
        await assert.rejects(requests.post('writer', raw, true), {
          status: 413,
        });
        rejectedOversized = true;
      }
      const proof = await signStage({
        scope: { group, stage, previous },
        commit,
        welcome,
        sign,
      });
      let progress = await requests.post('writer', {
        operation: 'reserve',
        proof,
      });
      if (exercising) {
        await checkIncompleteStage(requests, proof, stagePart(welcome, 0));
        progress = await checkInterruptedUpload({
          requests,
          server,
          proof,
          bytes: welcome,
        });
      }
      const input = { commit, welcome };
      for (const name of kinds)
        await uploadMissing(requests, {
          proof,
          name,
          bytes: input[name],
          confirmed: progress[name],
        });
      await confirmStage(requests, proof.id, exercising);
      previous = proof.id;
      const count =
        proof.manifest.commit.parts.length +
        proof.manifest.welcome.parts.length;
      largestStageParts = Math.max(largestStageParts, count);
      const received = await readStage(requests, proof, verify, exercising);
      assert.deepEqual(received.commit, commit);
      assert.deepEqual(received.welcome, welcome);
      return { ...received, parts: count };
    },
    evidence() {
      return {
        ...requests.evidence(),
        largestStageParts,
        rejectedOversized,
        resumedLostPartReply: true,
        incompleteStageWithheld: true,
        tamperedPartRejectedOnUploadAndDownload: true,
        unauthorizedReadRejected: true,
        idempotentAcceptance: true,
      };
    },
    close: server.close,
  };
}
