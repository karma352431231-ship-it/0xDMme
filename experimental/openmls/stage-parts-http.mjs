import { error as report } from 'node:console';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AccountError,
  base64,
  encode,
  keys,
  object,
} from '../../src/shared/account/index.ts';
import {
  partLimit,
  verifyAttachmentPart,
} from '../../src/shared/attachments/index.ts';
import { pilotBodyLimit } from '../../src/shared/openmls-pilot/index.ts';
import { integer } from '../../src/shared/vault/index.ts';
import { readAccountBody } from '../../src/server/account/http-body.ts';
import { ObjectStore } from '../../src/server/object-store/index.ts';
import { stageObjectName, verifyStage } from './stage-parts-format.mjs';

// This disposable fixture keeps the complete transfer trace until it exits.
const storageBudget = 768 * 1024 * 1024;
const objectsInStage = ['commit', 'welcome'];
const unavailable = () =>
  new AccountError(404, 'Membership stage unavailable.');

class StageStore {
  #objects;
  #config;
  #pending;
  #head = null;
  #nextStage = 1;
  #accepted = new Map();
  #reserved = 0;

  constructor(objects, config) {
    this.#objects = objects;
    this.#config = config;
  }

  async reserve(raw) {
    const proof = await verifyStage(raw, this.#config.verify);
    const { manifest, id } = proof;
    const existing = this.#find(id);
    if (existing) return this.#progress(existing);
    if (
      this.#pending ||
      manifest.group !== this.#config.group ||
      manifest.stage !== this.#nextStage ||
      manifest.previous !== this.#head
    )
      throw new AccountError(
        409,
        'Membership stage does not follow the accepted stage.',
      );
    const size = manifest.commit.bytes + manifest.welcome.bytes;
    if (this.#reserved + size > storageBudget)
      throw new AccountError(507, 'Stage fixture storage exhausted.');
    this.#pending = { proof, parts: { commit: new Set(), welcome: new Set() } };
    this.#reserved += size;
    return this.#progress(this.#pending);
  }

  #find(id) {
    return (
      this.#accepted.get(id) ??
      (this.#pending?.proof.id === id ? this.#pending : undefined)
    );
  }

  #progress(stage) {
    return {
      id: stage.proof.id,
      accepted: this.#accepted.has(stage.proof.id),
      commit: [...stage.parts.commit],
      welcome: [...stage.parts.welcome],
    };
  }

  progress(id) {
    const stage = this.#find(id);
    if (!stage) throw unavailable();
    return this.#progress(stage);
  }

  async put(input) {
    const stage = this.#find(input.id);
    if (!stage) throw unavailable();
    const { ref, name, index } = selectPart(stage, input);
    const bytes = base64(input.payload, partLimit);
    await verifyAttachmentPart(ref, index, bytes);
    const confirmed = stage.parts[name];
    if (!confirmed.has(index)) {
      const hash = await this.#objects.put(bytes);
      if (hash !== ref.parts[index].hash)
        throw new Error('Stage object storage returned an incorrect hash.');
      confirmed.add(index);
    }
    return { index, hash: ref.parts[index].hash };
  }

  async confirm(id) {
    const stage = this.#find(id);
    if (!stage) throw unavailable();
    if (this.#accepted.has(id)) return this.#progress(stage);
    for (const name of objectsInStage) {
      const ref = stage.proof.manifest[name];
      if (stage.parts[name].size !== ref.parts.length)
        throw new AccountError(409, 'Membership stage has missing parts.');
      await this.#verifyObject(ref);
    }
    this.#accepted.set(id, stage);
    this.#head = id;
    this.#nextStage++;
    this.#pending = undefined;
    return this.#progress(stage);
  }

  async #verifyObject(ref) {
    const hash = createHash('sha256');
    for (const part of ref.parts)
      hash.update(await this.#objects.read(part.hash));
    if (hash.digest('hex') !== ref.hash)
      throw new AccountError(400, 'Reassembled stage object does not match.');
  }

  manifest(id) {
    const stage = this.#accepted.get(id);
    if (!stage) throw unavailable();
    return stage.proof;
  }

  async read(input) {
    const stage = this.#accepted.get(input.id);
    if (!stage) throw unavailable();
    const { ref, index } = selectPart(stage, input);
    return { payload: encode(await this.#objects.read(ref.parts[index].hash)) };
  }
}

function selectPart(stage, { name: rawName, index: rawIndex }) {
  const name = stageObjectName(rawName);
  const ref = stage.proof.manifest[name];
  return { ref, name, index: integer(rawIndex, ref.parts.length - 1) };
}

function operate({ store, data, authorization, tokens }) {
  if (data.operation === 'manifest' || data.operation === 'read') {
    if (authorization !== tokens.reader) throw unavailable();
    if (data.operation === 'manifest') {
      keys(data, ['operation', 'id']);
      return store.manifest(data.id);
    }
    keys(data, ['operation', 'id', 'name', 'index']);
    return store.read(data);
  }
  if (authorization !== tokens.writer) throw unavailable();
  return writeStage(store, data);
}

function writeStage(store, data) {
  switch (data.operation) {
    case 'reserve':
      keys(data, ['operation', 'proof']);
      return store.reserve(data.proof);
    case 'progress':
      keys(data, ['operation', 'id']);
      return store.progress(data.id);
    case 'put':
      keys(data, ['operation', 'id', 'name', 'index', 'payload']);
      return store.put(data);
    case 'confirm':
      keys(data, ['operation', 'id']);
      return store.confirm(data.id);
    default:
      throw unavailable();
  }
}

function handler({ store, tokens, dropReply }) {
  let working = false;
  return async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/stage')
      throw unavailable();
    if (Number(request.headers['content-length']) > pilotBodyLimit)
      throw new AccountError(413, 'Request exceeds the limit.');
    if (working) throw new AccountError(429, 'Stage transfer is busy.');
    working = true;
    try {
      const data = object(await readAccountBody(request, pilotBodyLimit));
      const result = await operate({
        store,
        data,
        authorization: request.headers.authorization,
        tokens,
      });
      if (dropReply(data)) {
        response.destroy();
        return;
      }
      reply(response, 200, result);
    } finally {
      working = false;
    }
  };
}

function reply(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(value));
}

export async function localStageServer(config) {
  const directory = await mkdtemp(
    join(await realpath(tmpdir()), '0xdmme-mls-parts-'),
  );
  const tokens = {
    writer: `Bearer ${randomUUID()}`,
    reader: `Bearer ${randomUUID()}`,
  };
  let drop;
  const server = createServer();
  const dispose = async () => {
    const closed = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections();
    await closed;
    await rm(directory, { recursive: true, force: true });
  };
  try {
    const objects = new ObjectStore(directory);
    await objects.initialize();
    const serve = handler({
      store: new StageStore(objects, config),
      tokens,
      dropReply(data) {
        if (
          !drop ||
          data.operation !== 'put' ||
          data.name !== 'welcome' ||
          data.id !== drop.id ||
          data.index !== drop.index
        )
          return false;
        drop = undefined;
        return true;
      },
    });
    server.on('request', (request, response) => {
      void serve(request, response).catch((error) => {
        const expected = error instanceof AccountError;
        if (!response.destroyed)
          reply(response, expected ? error.status : 500, {
            error: expected ? error.message : 'Stage fixture failed.',
          });
        if (!expected) report(error);
      });
    });
    const listening = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await listening;
    const address = server.address();
    if (!address || typeof address === 'string')
      throw new Error('Local stage address missing.');
    return {
      url: `http://127.0.0.1:${address.port}/stage`,
      tokens,
      dropNextWelcomeReply(id, index) {
        drop = { id, index };
      },
      close: dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}
