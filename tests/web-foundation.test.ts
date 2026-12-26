import assert from 'node:assert/strict';
import { test } from 'node:test';
import { request } from 'node:http';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { cacheableRequest } from '../src/shared/pwa-policy/index.ts';
import { readWebConfiguration } from '../src/server/web-configuration/index.ts';
import {
  createWebServer,
  loadWebAssets,
} from '../src/server/web-host/index.ts';

const databaseUrl = 'postgresql://hash_talk_dev@127.0.0.1:45432/hash_talk_dev';

await test('the packaged emoji picker imports the shared real catalog', async () => {
  const assets = await loadWebAssets();
  const catalog = [...assets.keys()].find((path) =>
    /^\/emoji-catalog-.*\.js$/u.test(path),
  );
  const app = [...assets.keys()].find((path) => /^\/app-.*\.js$/u.test(path));
  assert.ok(catalog);
  assert.ok(app);
  assert.ok(
    Buffer.from(assets.get(app)?.content ?? [])
      .toString()
      .includes(catalog),
    'The app must import the catalog asset after the picker rendering moves.',
  );
});

await test('the application bundle may exceed 2 MiB, other assets may not', async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), '0xdmme-asset-size-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const load = async (path: string, bytes: Uint8Array) => {
    await writeFile(
      resolve(directory, 'assets.json'),
      JSON.stringify([
        { path: '/index.html', type: 'text/html' },
        { path: '/sw.js', type: 'text/javascript' },
        { path, type: 'text/javascript' },
      ]),
    );
    await writeFile(resolve(directory, path.slice(1)), bytes);
    return loadWebAssets(pathToFileURL(directory + '/'));
  };
  await writeFile(resolve(directory, 'index.html'), '0xDMme');
  await writeFile(resolve(directory, 'sw.js'), '');
  const application = '/app-0123456789abcdef.js';
  const bytes = Buffer.alloc(2 * 1024 * 1024 + 1, 0x61);
  assert.equal(
    (await load(application, bytes)).get(application)?.content.length,
    bytes.length,
  );
  await assert.rejects(
    load(application, Buffer.alloc(3 * 1024 * 1024 + 1, 0x61)),
    /Asset exceeds the limit/u,
  );
  await assert.rejects(
    load('/source-0123456789abcdef.tar.gz', bytes),
    /Asset exceeds the limit/u,
  );
});

await test('the site offers third-party licenses and sources, never the authored source', async () => {
  const assets = await loadWebAssets();
  const text = (path: string) =>
    Buffer.from(assets.get(path)?.content ?? []).toString();
  assert.ok(
    ![...assets.keys()].some(
      (path) => path.endsWith('.tar.gz') && path.startsWith('/source-'),
    ),
  );
  const licenses = text('/licenses.html');
  for (const component of [
    '@matrix-org/matrix-sdk-crypto-wasm 18.9.0',
    '@noble/curves ',
    '@scure/base ',
    '@wallet-standard/app ',
    'ethers ',
    'libsodium ',
    'libsodium-wrappers ',
    'qr ',
    'Twemoji ',
    'Figtree',
    'MetaMask mark',
  ])
    assert.ok(licenses.includes(`<strong>${component}`), component);
  for (const [, path] of licenses.matchAll(/<li><a href="([^"]+)"/gu))
    assert.ok(assets.has(path!), `Offered source is missing: ${path}`);
  const worker = text('/sw.js');
  assert.ok(!worker.includes('/licenses.html'));
  verifyEmojiSources(assets, worker);
  const preferredPath = [...assets.keys()].find((path) =>
    path.endsWith('.tar.xz'),
  );
  assert.ok(preferredPath);
  assert.ok(
    (assets.get(preferredPath)?.content.length ?? Infinity) <= 2 * 1024 * 1024,
  );
  assert.ok(!worker.includes(preferredPath));
  verifyMatrixSources(assets, worker);
});
function verifyEmojiSources(
  assets: ReadonlyMap<string, { content: Uint8Array }>,
  worker: string,
): void {
  const emojiPath = '/emoji-d7a2c1166a29ac85.json.gz';
  const emoji = assets.get(emojiPath);
  assert.ok(emoji && emoji.content.length <= 2 * 1024 * 1024);
  assert.equal(
    createHash('sha256').update(emoji.content).digest('hex'),
    'd7a2c1166a29ac85606f146f0ebf025606cc1ba0e597c6ef38cf0c691968b80a',
  );
  assert.ok(worker.includes(emojiPath));
  assert.match(
    Buffer.from(assets.get('/licenses.html')?.content ?? []).toString(),
    /\/emoji-d7a2c1166a29ac85\.json\.gz/u,
  );
}
function verifyMatrixSources(
  assets: ReadonlyMap<string, { content: Uint8Array }>,
  worker: string,
): void {
  const matrixParts = [...assets.keys()]
    .filter((path) => /matrix-crypto-18\.9\.0-source-.*\.bin$/u.test(path))
    .sort();
  assert.equal(matrixParts.length, 18);
  for (const path of matrixParts) {
    assert.ok(
      (assets.get(path)?.content.length ?? Infinity) <= 2 * 1024 * 1024,
    );
    assert.ok(!worker.includes(path));
  }
  const sources = Buffer.concat(
    matrixParts.map((path) => Buffer.from(assets.get(path)?.content ?? [])),
  );
  assert.equal(
    createHash('sha256').update(sources).digest('hex'),
    '1da81a1b9089e833800becb0fbd3ac46dd323d445cd8856c53695db13d4bfc60',
  );
  assert.ok(assets.get('/matrix-crypto-18.9.0.wasm'));
}

await test('configuration isolates local database and objects and rejects public profiles', () => {
  assert.deepEqual(
    readWebConfiguration({
      HASH_TALK_DATABASE_URL: databaseUrl,
      HASH_TALK_ACCOUNT_CAPACITY_BYTES: '900000000',
    }).contentCapacity,
    { mode: 'fixed', bytes: 900000000 },
  );
  assert.equal(
    readWebConfiguration({ HASH_TALK_DATABASE_URL: databaseUrl }).port,
    45100,
  );
  for (const value of [
    undefined,
    'postgresql://127.0.0.1/another_project',
    'postgresql://remote.example/hash_talk_dev',
    `${databaseUrl}?options=x`,
  ]) {
    assert.throws(() =>
      readWebConfiguration(value ? { HASH_TALK_DATABASE_URL: value } : {}),
    );
  }
  for (const overrides of [
    { HASH_TALK_PROFILE: 'production' },
    { HASH_TALK_PORT: '65536' },
    { HASH_TALK_PORT: '45100x' },
    { HASH_TALK_OBJECT_DIRECTORY: '/tmp/objects' },
    { HASH_TALK_OBJECT_DIRECTORY: '.local/../public' },
    { HASH_TALK_ISOLATED_COMMUNITY_UPLOADS: '1' },
  ])
    assert.throws(() =>
      readWebConfiguration({
        HASH_TALK_DATABASE_URL: databaseUrl,
        ...overrides,
      }),
    );
});

await test('staging requires canonical HTTPS origin, dedicated cluster and role and confined objects', () => {
  const environment = {
    HASH_TALK_PROFILE: 'staging',
    HASH_TALK_PUBLIC_ORIGIN: 'https://0xdmme.app',
    HASH_TALK_DATABASE_URL:
      'postgresql://hash_talk_stage:synthetic@127.0.0.1:45433/hash_talk_stage',
  };
  const config = readWebConfiguration(environment);
  assert.equal(config.profile, 'staging');
  assert.equal(config.isolatedCommunityUploads, undefined);
  assert.equal(
    readWebConfiguration({
      ...environment,
      HASH_TALK_ISOLATED_COMMUNITY_UPLOADS: '1',
    }).isolatedCommunityUploads,
    true,
  );
  assert.deepEqual(config.contentCapacity, {
    mode: 'volume',
    directory: '/opt/0xdmme/release',
  });
  for (const retired of ['900000000', '0', 'invalid'])
    assert.deepEqual(
      readWebConfiguration({
        ...environment,
        HASH_TALK_ACCOUNT_CAPACITY_BYTES: retired,
      }).contentCapacity,
      config.contentCapacity,
    );
  assert.equal(config.origin, 'https://0xdmme.app');
  assert.equal(config.port, 45113);
  assert.equal(config.socketPath, '/run/0xdmme-web/web.sock');
  assert.equal(config.objectDirectory, '/var/lib/0xdmme/data/objects/content');
  for (const overrides of [
    { HASH_TALK_PUBLIC_ORIGIN: undefined },
    { HASH_TALK_PUBLIC_ORIGIN: 'http://0xdmme.app' },
    { HASH_TALK_PUBLIC_ORIGIN: 'https://attacker.example' },
    { HASH_TALK_PUBLIC_ORIGIN: 'https://0xdmme.app/path' },
    { HASH_TALK_DATABASE_URL: databaseUrl },
    {
      HASH_TALK_DATABASE_URL: environment.HASH_TALK_DATABASE_URL.replace(
        ':45433',
        ':5432',
      ),
    },
    {
      HASH_TALK_DATABASE_URL: environment.HASH_TALK_DATABASE_URL.replace(
        ':synthetic',
        '',
      ),
    },
    { HASH_TALK_OBJECT_DIRECTORY: '/var/lib/another-project' },
    { HASH_TALK_OBJECT_DIRECTORY: '/var/lib/0xdmme/data/objects/../postgres' },
    { HASH_TALK_ISOLATED_COMMUNITY_UPLOADS: 'true' },
  ])
    assert.throws(() => readWebConfiguration({ ...environment, ...overrides }));
});

await test('offline policy restricts cache to pinned public build assets', () => {
  const origin = 'https://hash-talk.example';
  const assets = [
    '/',
    '/app-abcd.js',
    '/wallet.html',
    '/wallet-approval',
    '/phantom-probe.html',
  ];
  assert.equal(
    cacheableRequest(new Request(`${origin}/`), origin, assets),
    true,
  );
  for (const path of [
    '/health/ready',
    '/api/messages',
    '/objects/private',
    '/?secret=x',
    '/?atualizar=1',
    '/app-old.js',
    '/wallet.html',
    '/wallet-approval',
    '/wallet-entry?ticket=synthetic',
    '/api/account/approval-request',
    '/phantom-probe.html',
    '/phantom-probe.html?state=synthetic',
  ])
    assert.equal(
      cacheableRequest(new Request(`${origin}${path}`), origin, assets),
      false,
    );
  assert.equal(
    cacheableRequest(
      new Request(`${origin}/`, { method: 'POST' }),
      origin,
      assets,
    ),
    false,
  );
  assert.equal(
    cacheableRequest(
      new Request(`${origin}/`, {
        headers: { authorization: 'Bearer synthetic' },
      }),
      origin,
      assets,
    ),
    false,
  );
  assert.equal(
    cacheableRequest(new Request('https://remote.example/'), origin, assets),
    false,
  );
});

await test('server rejects origin violations, mutations, traversal and private data; health fails without persistence', async (t) => {
  let healthy = true;
  const assets = await loadWebAssets();
  const host = createWebServer({
    origin: 'http://127.0.0.1:45100',
    assets,
    database: { healthy: () => Promise.resolve(healthy) },
    objects: { healthy: () => Promise.resolve(true) },
  });
  await new Promise<void>((resolve) =>
    host.server.listen(0, '127.0.0.1', resolve),
  );
  t.after(() => host.close());
  const address = host.server.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  function get(
    path: string,
    headers: Record<string, string> = {},
    method = 'GET',
  ) {
    return new Promise<{
      status: number;
      headers: Record<string, unknown>;
      body: string;
    }>((resolve, reject) => {
      const req = request(
        {
          hostname: '127.0.0.1',
          port,
          path,
          method,
          headers: { host: '127.0.0.1:45100', ...headers },
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => chunks.push(chunk));
          response.on('end', () =>
            resolve({
              status: response.statusCode ?? 0,
              headers: response.headers,
              body: Buffer.concat(chunks).toString(),
            }),
          );
          response.on('error', reject);
        },
      );
      req.on('error', reject);
      req.end();
    });
  }
  const navigationHeaders = {
    'sec-fetch-site': 'cross-site',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-dest': 'document',
  };
  assert.equal((await get('/', navigationHeaders)).status, 200);
  const fresh = await get('/?atualizar=1', navigationHeaders);
  assert.equal(fresh.status, 200);
  assert.equal(fresh.body, (await get('/')).body);
  assert.equal(fresh.headers['cache-control'], 'no-store');
  assert.match(
    String(fresh.headers['content-security-policy']),
    /'wasm-unsafe-eval'/u,
  );
  assert.equal(
    fresh.headers['permissions-policy'],
    'camera=(self), microphone=(self), geolocation=(), payment=()',
  );
  assert.equal(
    (await get('/?atualizar=1', navigationHeaders, 'POST')).status,
    403,
  );
  assert.equal((await get('/?atualizar=1', {}, 'POST')).status, 405);
  assert.equal(
    (await get('/?atualizar=1', { 'sec-fetch-site': 'cross-site' })).status,
    403,
  );
  for (const path of [
    '/?atualizar=2',
    '/?atualizar=1&extra=1',
    '/?atualizar=1&atualizar=1',
  ])
    assert.equal((await get(path)).status, 404);
  for (const path of [
    '/split/feed',
    '/communities/id/AAAAAAAAQACAAAAAAAAAAQ/posts/AAAAAAAAQACAAAAAAAAAAg',
    '/split/communities/id/AAAAAAAAQACAAAAAAAAAAQ/posts/AAAAAAAAQACAAAAAAAAAAg',
    '/split/profile/karma',
    '/users/handle/karma',
    '/communities/new-community',
    '/communities/new-community/posts/' + crypto.randomUUID(),
    '/settings/privacy',
  ]) {
    const direct = await get(path);
    assert.equal(direct.status, 200, path);
    assert.match(
      String(direct.headers['content-security-policy']),
      /'wasm-unsafe-eval'/u,
    );
    assert.equal(direct.headers['cache-control'], 'no-store');
  }
  for (const path of [
    '/api/unknown',
    '/split/unknown',
    '/users/handle/karma/extra',
  ])
    assert.equal((await get(path)).status, 404, path);
  const loaded = assets.get('/');
  assert.ok(loaded);
  const publicHash = createHash('sha256').update(loaded.content).digest('hex');
  const conditional = await get('/', { 'if-none-match': `"${publicHash}"` });
  assert.equal(conditional.status, 304);
  assert.equal(conditional.body, '');
  assert.equal(conditional.headers.etag, `"${publicHash}"`);
  assert.equal(conditional.headers['cache-control'], 'no-store');
  const changed = await get('/', { 'if-none-match': `"${'0'.repeat(64)}"` });
  assert.equal(changed.status, 200);
  assert.equal(changed.headers.etag, `"${publicHash}"`);
  assert.equal(
    createHash('sha256').update(changed.body).digest('hex'),
    publicHash,
  );
  assert.equal(
    (
      await get('/', {
        'if-none-match': `"${publicHash}"`,
        'sec-fetch-site': 'cross-site',
      })
    ).status,
    403,
  );
  const approval = await get('/wallet.html', navigationHeaders);
  assert.equal(approval.status, 200);
  assert.match(approval.body, /Confirm signature/u);
  assert.equal(approval.headers['cache-control'], 'no-store');
  assert.doesNotMatch(
    String(approval.headers['content-security-policy']),
    /wasm-unsafe-eval/u,
  );
  const nativeProbe = await get(
    '/phantom-probe.html?state=synthetic&phase=connect',
    navigationHeaders,
  );
  assert.equal(nativeProbe.status, 200);
  assert.match(nativeProbe.body, /not create an account/u);
  assert.equal(nativeProbe.headers['cache-control'], 'no-store');
  assert.equal(nativeProbe.headers['referrer-policy'], 'no-referrer');
  assert.match(
    String(nativeProbe.headers['content-security-policy']),
    /script-src 'self' 'wasm-unsafe-eval';/u,
  );
  assert.doesNotMatch(
    String(nativeProbe.headers['content-security-policy']),
    /'unsafe-eval'|'unsafe-inline'|https:/u,
  );
  for (const [path, headers, method, expectedStatus] of [
    ['/phantom-probe.html', {}, 'HEAD', 200],
    ['/phantom-probe.html', navigationHeaders, 'POST', 403],
    ['/phantom-probe.html', {}, 'POST', 405],
    ['/phantom-probe.html?state=' + 'a'.repeat(6144), {}, 'GET', 404],
    ['/api/account/session', navigationHeaders, 'GET', 403],
  ] as const) {
    const response = await get(path, headers, method);
    assert.equal(response.status, expectedStatus);
    assert.equal(
      String(response.headers['content-security-policy']).includes(
        "'wasm-unsafe-eval'",
      ),
      expectedStatus === 200,
    );
  }
  assert.equal(
    (
      await get(
        '/phantom-probe.html?state=synthetic',
        navigationHeaders,
        'POST',
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await get('/phantom-probe.html?state=synthetic', {
        'sec-fetch-site': 'cross-site',
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await get(
        '/phantom-probe.html?state=' + 'a'.repeat(6144),
        navigationHeaders,
      )
    ).status,
    403,
  );
  assert.equal(
    (await get('/wallet.html', navigationHeaders, 'POST')).status,
    403,
  );
  assert.equal(
    (await get('/api/account/session', navigationHeaders)).status,
    403,
  );
  assert.equal(
    (await get('/', { 'sec-fetch-site': 'cross-site' })).status,
    403,
  );
  assert.equal((await get('/', navigationHeaders, 'POST')).status, 403);
  const page = await get('/');
  assert.equal(page.status, 200);
  assert.match(page.body, /0xDMme/);
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.equal(
    page.headers['permissions-policy'],
    'camera=(self), microphone=(self), geolocation=(), payment=()',
  );
  assert.equal(
    (await get('/wallet.html')).headers['permissions-policy'],
    'camera=(), microphone=(), geolocation=(), payment=()',
  );
  assert.match(
    String(page.headers['content-security-policy']),
    /frame-ancestors 'none'/,
  );
  // Only the app shell may reach KLIPY and the opt-in YouTube player.
  const shellPolicy = String(page.headers['content-security-policy']);
  assert.doesNotMatch(shellPolicy, /'unsafe-eval'|'unsafe-inline'/u);
  assert.deepEqual(
    [...new Set(shellPolicy.match(/https:\/\/[^\s;]+/gu))].sort(),
    [
      'https://api.klipy.com',
      'https://static.klipy.com',
      'https://static.klipy.com/ii/',
      'https://www.youtube-nocookie.com',
    ],
  );
  assert.match(shellPolicy, /script-src 'self' 'wasm-unsafe-eval';/u);
  assert.match(shellPolicy, /media-src blob: https:\/\/static\.klipy\.com;/u);
  assert.match(
    shellPolicy,
    /connect-src 'self' blob: https:\/\/api\.klipy\.com https:\/\/static\.klipy\.com\/ii\/;/u,
  );
  assert.match(shellPolicy, /frame-src https:\/\/www\.youtube-nocookie\.com;/u);
  assert.doesNotMatch(
    String((await get('/wallet.html')).headers['content-security-policy']),
    /https:/u,
  );
  const voiceWorklet = [...assets.keys()].find((path) =>
    path.startsWith('/voice-worklet-'),
  );
  assert.ok(voiceWorklet);
  assert.equal((await get(voiceWorklet)).status, 200);
  const attachmentWorker = [...assets.keys()].find((path) =>
    path.startsWith('/attachment-worker-'),
  );
  assert.ok(attachmentWorker);
  const attachmentResponse = await get(attachmentWorker);
  assert.equal(attachmentResponse.status, 200);
  assert.match(
    String(attachmentResponse.headers['content-security-policy']),
    /script-src 'self' 'wasm-unsafe-eval';/u,
  );
  assert.doesNotMatch(
    String(attachmentResponse.headers['content-security-policy']),
    /'unsafe-eval'|'unsafe-inline'|https:/u,
  );
  assert.equal(
    attachmentResponse.headers['permissions-policy'],
    'camera=(), microphone=(), geolocation=(), payment=()',
  );
  const notificationPolicy = String(
    (await get('/sw.js')).headers['content-security-policy'],
  );
  assert.match(notificationPolicy, /script-src 'self' 'wasm-unsafe-eval';/u);
  assert.match(notificationPolicy, /img-src 'self' blob: data:;/u);
  assert.doesNotMatch(
    notificationPolicy,
    /(?:api|static)\.klipy|youtube|unsafe-inline|script-src[^;]*'unsafe-eval'/u,
  );
  assert.doesNotMatch(shellPolicy, /img-src[^;]*data:/u);
  assert.equal((await get('/', { host: 'attacker.example' })).status, 403);
  assert.equal(
    (await get('/', { origin: 'https://attacker.example' })).status,
    403,
  );
  assert.equal(
    (await get('/', { 'sec-fetch-site': 'cross-site' })).status,
    403,
  );
  assert.equal((await get('/', {}, 'POST')).status, 405);
  for (const path of [
    '/../.env',
    '/%2e%2e/.env',
    '/.local/objects',
    '/api/config',
    '/?secret=x',
  ])
    assert.equal((await get(path)).status, 404);
  assert.equal((await get('/', {}, 'HEAD')).body, '');
  assert.equal((await get('/health/ready')).status, 200);
  healthy = false;
  assert.equal((await get('/health/ready')).status, 503);
  const live = await get('/health/live');
  assert.equal(live.status, 200);
  const clock = Number(live.headers['x-0xdmme-server-time']);
  assert.ok(Number.isSafeInteger(clock) && Math.abs(Date.now() - clock) < 5000);
  const manifest = JSON.parse((await get('/manifest.webmanifest')).body) as {
    icons: { src: string }[];
  };
  assert.equal(manifest.icons.length, 2);
  for (const icon of manifest.icons)
    assert.equal((await get(icon.src)).status, 200);
  const worker = await get('/sw.js');
  assert.equal(worker.headers['service-worker-allowed'], '/');
  assert.doesNotMatch(worker.body, /\{\{ASSETS\}\}|\{\{VERSION\}\}/u);
});

await test('web accepts more than 32 simultaneous sockets without a fixed visitor ceiling', async (t) => {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let admitted = 0;
  let ready = () => {};
  const allAdmitted = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const host = createWebServer({
    origin: 'http://127.0.0.1:45100',
    assets: new Map(),
    database: { healthy: () => Promise.resolve(true) },
    objects: { healthy: () => Promise.resolve(true) },
    publicProfiles: {
      handle: async (_request, response) => {
        if (++admitted === 40) ready();
        await gate;
        response.end('synthetic');
      },
      close: () => {},
    },
  });
  t.after(() => host.close());
  await new Promise<void>((resolve) =>
    host.server.listen(0, '127.0.0.1', resolve),
  );
  const address = host.server.address();
  assert.ok(address && typeof address !== 'string');
  const clients = Array.from(
    { length: 40 },
    () =>
      new Promise<number>((resolve) => {
        const client = request(
          {
            hostname: '127.0.0.1',
            port: address.port,
            path: '/api/public-profiles/synthetic',
            agent: false,
            headers: { Host: '127.0.0.1:45100' },
          },
          (response) => {
            response.resume();
            response.once('end', () => resolve(response.statusCode ?? 0));
          },
        );
        client.once('error', () => resolve(0));
        client.end();
      }),
  );
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      allAdmitted,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(
          () => reject(new Error('Not all sockets were admitted.')),
          5000,
        );
      }),
    ]);
    assert.equal(admitted, 40);
  } finally {
    clearTimeout(timeout);
    release();
    const statuses = await Promise.all(clients);
    assert.ok(statuses.every((status) => status === 200));
  }
});
