import assert from 'node:assert/strict';
import { request } from 'node:http';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { encode } from '../../src/shared/account/index.ts';
import { sign } from '../../src/shared/devices/index.ts';
import { messageBody } from '../../src/shared/messages/index.ts';
import type { CommunityMediaSource } from '../../src/shared/community-media/index.ts';
import { communityMediaState } from '../../src/shared/community-media/index.ts';
import { createAccountHandler } from '../../src/server/account/index.ts';
import type { AccountService } from '../../src/server/account/index.ts';
import { createCommunityUploadServer } from '../../src/server/community-upload/server.ts';
import { CommunityUploadDatabase } from '../../src/server/database/index.ts';
import type { Database } from '../../src/server/database/index.ts';
import { MessageService } from '../../src/server/messages/index.ts';
import { ObjectStore } from '../../src/server/object-store/index.ts';
import { createPublicProfileHandler } from '../../src/server/public-profile/index.ts';
import type { PublicProfileService } from '../../src/server/public-profile/index.ts';
import { createWebServer } from '../../src/server/web-host/index.ts';
import { deferred, waitForBoundary } from '../fixtures/deferred.ts';
import type { createCommunityAccount } from './community-fixture.ts';

type Actor = Awaited<ReturnType<typeof createCommunityAccount>>;

/** Releasing the lease closes its session; PostgreSQL frees the advisory lock
 * when that session ends, slightly later. Any other refusal still fails. */
async function afterOwnerRelease<T>(claim: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      return await claim();
    } catch (error: unknown) {
      const held =
        error instanceof Error && /recovery owner/u.test(error.message);
      if (!held || Date.now() >= deadline) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function listen(
  server: ReturnType<typeof createWebServer>['server'],
  socketPath: string,
) {
  return new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

function overSocket(options: {
  socketPath: string;
  origin: string;
  actor: Actor;
  path: string;
  data?: unknown;
}) {
  const { socketPath, origin, actor, path, data } = options;
  const body = data === undefined ? undefined : JSON.stringify(data);
  const headers = {
    host: new URL(origin).host,
    origin,
    cookie: `hash-talk-session=${actor.login.sessionToken}`,
    'x-hash-talk-csrf': actor.login.session.csrf,
    ...(body === undefined
      ? {}
      : {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        }),
  };
  return new Promise<{ status: number | undefined; body: unknown }>(
    (resolve, reject) => {
      const outgoing = request(
        {
          socketPath,
          path,
          method: body === undefined ? 'GET' : 'POST',
          headers,
        },
        (response) => {
          let text = '';
          response.setEncoding('utf8');
          response.on('data', (chunk: string) => {
            text += chunk;
          });
          response.on('error', reject);
          response.on('end', () => {
            try {
              resolve({
                status: response.statusCode,
                body: text ? (JSON.parse(text) as unknown) : null,
              });
            } catch (error: unknown) {
              reject(
                error instanceof Error
                  ? error
                  : new Error('Invalid test response.'),
              );
            }
          });
        },
      );
      outgoing.on('error', reject);
      outgoing.end(body);
    },
  );
}

async function messageProof(
  actor: Actor,
  operation: string,
  payload: Record<string, unknown>,
) {
  const { accountId, deviceId } = actor.login.session;
  const body = { directory: actor.directory, deviceId, payload };
  return {
    ...body,
    signature: await sign(
      actor.identity.signing,
      messageBody(accountId, deviceId, operation, body),
    ),
  };
}

export async function verifyCommunityUploadIsolation(
  t: TestContext,
  input: {
    db: Database;
    databaseUrl: string;
    origin: string;
    root: string;
    account: AccountService;
    profiles: PublicProfileService;
    actor: Actor;
    peer: { id: string; handle: string };
    community: string;
    source: CommunityMediaSource;
    bytes: Uint8Array;
  },
) {
  const {
    db,
    origin,
    root,
    actor,
    peer,
    community,
    source,
    account,
    profiles,
  } = input;
  const uploadDatabase = new CommunityUploadDatabase(
    input.databaseUrl,
    3_000_000_000,
  );
  let activeUpload:
    Awaited<ReturnType<typeof createCommunityUploadServer>> | undefined =
    undefined;
  t.after(async () => {
    try {
      await activeUpload?.close();
    } finally {
      await uploadDatabase.close();
    }
  });
  const options = {
    database: uploadDatabase,
    origin,
    directory: root,
    environment: process.env,
    ownerLost: () =>
      assert.fail('The isolated upload connection ended unexpectedly.'),
  };
  const embedded = await db.claimMediaOwner(options.ownerLost);
  try {
    await assert.rejects(
      createCommunityUploadServer(options),
      /recovery owner/u,
    );
  } finally {
    embedded();
  }

  const upload = await afterOwnerRelease(() =>
    createCommunityUploadServer(options),
  );
  activeUpload = upload;
  await assert.rejects(
    db.claimMediaOwner(options.ownerLost),
    /recovery owner/u,
  );
  const uploadSocket = join(root, 'upload.sock');
  await listen(upload.server, uploadSocket);

  const objects = new ObjectStore(join(root, 'chat-isolation'));
  await objects.initialize();
  const messages = new MessageService(db, db.devices, objects);
  const web = createWebServer({
    origin,
    assets: new Map(),
    database: db,
    objects,
    publicProfiles: createPublicProfileHandler((handle) =>
      profiles.read(handle),
    ),
    account: createAccountHandler({
      service: account,
      origin,
      messages,
      isolatedCommunityUploads: true,
    }),
  });
  t.after(async () => {
    await web.close();
    await messages.close();
  });
  const webSocket = join(root, 'web.sock');
  await listen(web.server, webSocket);
  const call = (socketPath: string, path: string, data?: unknown) =>
    overSocket({ socketPath, origin, actor, path, data });
  const uploadRoot = '/api/account/communities';
  const messageRoot = '/api/account/messages';
  const reservation = { id: community, source };
  const reserved = await call(
    uploadSocket,
    `${uploadRoot}/media-reserve`,
    await actor.proof('media-reserve', reservation),
  );
  assert.equal(reserved.status, 200);
  assert.equal(communityMediaState(reserved.body).source.id, source.id);
  const status = await actor.proof('media-status', {
    id: community,
    media: source.id,
  });
  assert.equal(
    (await call(webSocket, `${uploadRoot}/media-status`, status)).status,
    503,
  );
  assert.equal(
    (await call(uploadSocket, `${messageRoot}/snapshot`, {})).status,
    404,
  );

  const originalStatus = uploadDatabase.media.status.bind(uploadDatabase.media);
  const gate = deferred<void>();
  const allUploadSlotsBusy = deferred<void>();
  let admitted = 0;
  const hold = t.mock.method(
    uploadDatabase.media,
    'status',
    async (...args: Parameters<typeof originalStatus>) => {
      if (++admitted === 16) allUploadSlotsBusy.resolve();
      await gate.promise;
      return originalStatus(...args);
    },
  );
  const accepted = Promise.all(
    Array.from({ length: 16 }, () =>
      call(uploadSocket, `${uploadRoot}/media-status`, status),
    ),
  );
  try {
    await waitForBoundary(allUploadSlotsBusy.promise);
    assert.equal(
      (await call(uploadSocket, `${uploadRoot}/media-status`, status)).status,
      429,
    );
    const handle = await call(webSocket, `/api/public-profiles/${peer.handle}`);
    assert.equal(handle.status, 200);
    for (const [operation, data] of [
      ['snapshot', {}],
      ['group-list', { after: null }],
      ['dm-profile', { peer: peer.id }],
    ] as const) {
      const proof = await messageProof(actor, operation, data);
      const response = await waitForBoundary(
        call(webSocket, `${messageRoot}/${operation}`, proof),
      );
      assert.equal(response.status, 200, JSON.stringify(response.body));
    }
  } finally {
    gate.resolve();
    await accepted;
    hold.mock.restore();
  }
  assert.ok((await accepted).every((response) => response.status === 200));
  assert.equal(
    (await call(uploadSocket, `${uploadRoot}/media-status`, status)).status,
    200,
  );
  const payload = {
    id: community,
    media: source.id,
    index: 0,
    bytes: encode(input.bytes),
  };
  const written = await call(
    uploadSocket,
    `${uploadRoot}/media-part`,
    await actor.proof('media-part', payload),
  );
  assert.equal(written.status, 200);
  assert.equal(communityMediaState(written.body).received, 1);
  assert.equal(
    (
      await call(
        uploadSocket,
        `${uploadRoot}/media-cancel`,
        await actor.proof('media-cancel', { id: community, media: source.id }),
      )
    ).status,
    200,
  );
  await upload.close();
  const restored = await afterOwnerRelease(() =>
    db.claimMediaOwner(options.ownerLost),
  );
  restored();
}
