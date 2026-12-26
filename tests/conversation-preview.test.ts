import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ConversationPreviewLoader,
  conversationPreview,
  paintConversationPreview,
} from '../src/client/conversation-preview/index.ts';
import { messageTime } from '../src/client/message-presentation/index.ts';
import {
  currentLanguage,
  setActiveLanguage,
} from '../src/shared/i18n/index.ts';
import { readDirectoryPreviews } from '../src/client/messages/directory-previews.ts';
import { readDmDirectoryPreviews } from '../src/client/social-dm/directory-previews.ts';
import { ChatNode } from './fixtures/chat-dom.ts';
import { deferred } from './fixtures/deferred.ts';

await test('startup waits for an active preview and its coalesced successor before starting maintenance', async () => {
  const held = deferred<Map<string, ReturnType<typeof conversationPreview>>>();
  let reads = 0,
    settled = false;
  const loader = new ConversationPreviewLoader({
    load: () => (++reads === 1 ? held.promise : Promise.resolve(new Map())),
    changed() {},
  });
  const old = loader.refresh(['old']);
  const startup = loader.prepare(['current']).then((admitted) => {
    settled = admitted;
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  held.resolve(new Map());
  await Promise.all([old, startup]);
  assert.equal(reads, 2);
  assert.equal(settled, true);
});

await test('rows shown early stay until the list read replaces them, and never replace a verified one', async () => {
  const row = (id: string, sequence: number) => ({
    id,
    sequence,
    text: id,
    own: false,
    read: false,
  });
  const held = deferred<Map<string, ReturnType<typeof conversationPreview>>>();
  let changes = 0;
  const loader = new ConversationPreviewLoader({
    load: () => held.promise,
    changed: () => changes++,
    exclude: () => ['open'],
  });
  const reading = loader.prepare(['ana', 'bia', 'open']);
  loader.anticipate(
    new Map([
      ['ana', row('early', 5)],
      ['bia', row('deleted', 4)],
      ['open', row('open', 6)],
    ]),
  );
  assert.deepEqual([...loader.values.keys()], ['ana', 'bia']);
  held.resolve(new Map([['ana', row('read', 7)]]));
  await reading;
  assert.deepEqual([...loader.values.keys()], ['ana']);
  loader.anticipate(new Map([['ana', row('early', 5)]]));
  assert.equal(loader.values.get('ana')?.id, 'read');
  assert.equal(changes, 2);
});

await test('startup preview admission keeps a request while foreground work is active', async () => {
  let available = false,
    reads = 0;
  const loader = new ConversationPreviewLoader({
    available: () => available,
    load: () => {
      reads++;
      return Promise.resolve(new Map());
    },
    changed() {},
  });
  assert.equal(await loader.prepare(['current']), false);
  assert.equal(reads, 0);
  available = true;
  loader.resume();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(reads, 1);
});

await test('last message shows text and checkmarks only when sent; AM/PM is language-independent', (t) => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'document'),
    language = currentLanguage();
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      createElement: (tag: string) => new ChatNode(tag),
      createElementNS: (_ns: string, tag: string) => new ChatNode(tag),
    },
  });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'document', original);
    else Reflect.deleteProperty(globalThis, 'document');
    setActiveLanguage(language);
  });
  const sentAt = new Date(2026, 9, 15, 13, 4).getTime();
  for (const language of ['en', 'zh-CN'] as const) {
    setActiveLanguage(language);
    assert.equal(messageTime(sentAt)?.textContent, '01:04 PM');
    assert.equal(
      messageTime(new Date(2026, 9, 15, 7, 29).getTime())?.textContent,
      '07:29 AM',
    );
  }
  const copy = new ChatNode(),
    detail = new ChatNode('small');
  copy.append(detail);
  const preview = conversationPreview({
    id: crypto.randomUUID(),
    kind: 'text',
    text: 'old',
    displayText: 'Latest\nmessage',
    own: true,
    sentAt,
    delivery: 'received',
    read: true,
  });
  paintConversationPreview(copy as unknown as HTMLElement, preview);
  assert.equal(
    detail.querySelector('svg')?.getAttribute('class'),
    'message-checks green',
  );
  assert.equal(detail.textContent.includes('Latest message'), true);
  paintConversationPreview(copy as unknown as HTMLElement, {
    ...preview,
    own: false,
  });
  assert.equal(detail.querySelector('svg'), null);
  assert.equal(copy.querySelectorAll('time').length, 1);
});

await test('account change invalidates pending preview; failure closes previews without simulating success', async () => {
  const pending =
    deferred<Map<string, ReturnType<typeof conversationPreview>>>();
  const loader = new ConversationPreviewLoader({
    load: () => pending.promise,
    changed: () => {},
  });
  const read = loader.refresh(['peer']);
  loader.clear();
  pending.resolve(
    new Map([
      [
        'peer',
        conversationPreview({
          id: 'old',
          kind: 'text',
          text: 'old',
          displayText: 'old',
          own: false,
        }),
      ],
    ]),
  );
  await read;
  assert.equal(loader.values.size, 0);
  const failed = new ConversationPreviewLoader({
    load: () => Promise.reject(new Error('permission changed')),
    changed: () => {},
  });
  await failed.refresh(['peer']);
  assert.equal(failed.failed, true);
  assert.equal(failed.values.size, 0);
});

await test('private preview uses the current original and own receipts without daily-read', async () => {
  const peer = crypto.randomUUID(),
    self = crypto.randomUUID(),
    id = crypto.randomUUID(),
    hash = 'a'.repeat(64);
  const item = {
    id,
    hash,
    kind: 'text' as const,
    sender: self,
    recipient: peer,
    sequence: 1,
    deleted: false,
    deletion: null,
    sender_revision: 1,
    recipient_revision: 1,
    queue_active: false,
    status: 'received',
  };
  const calls: string[] = [];
  const previews = await readDirectoryPreviews({
    peers: [peer],
    guard: () => {},
    read: () =>
      Promise.resolve([
        {
          id,
          hash,
          kind: 'text',
          peer,
          text: 'Sent from list',
          own: true,
          sequence: 1,
          author: self,
          state: 'Recebida',
          sentAt: 1760000000000,
        },
      ]),
    api: (operation) => {
      calls.push(operation);
      switch (operation) {
        case 'snapshot':
          return Promise.resolve({ revision: 1 });
        case 'preview':
          return Promise.resolve({ items: [item], next: null });
        case 'relations':
          return Promise.resolve({ items: [], next: null });
        case 'delivery':
          return Promise.resolve([
            { id, hash, queue_active: false, recipient_received: true },
          ]);
        case 'daily-receipts':
          return Promise.resolve([id]);
        case 'confirm':
          return Promise.resolve({ status: 'confirmed' });
        default:
          throw new Error(`Unexpected directory operation: ${operation}`);
      }
    },
  });
  assert.equal(previews.get(peer)?.text, 'Sent from list');
  assert.equal(previews.get(peer)?.read, true);
  assert.equal(calls.includes('daily-read'), false);
});

await test('public preview selects the latest sent or received message and queries checkmarks in one batch', async () => {
  const peers = [crypto.randomUUID(), crypto.randomUUID()];
  const base = {
    type: 'dm-message' as const,
    self: crypto.randomUUID(),
    hash: 'a'.repeat(64),
    kind: 'text' as const,
    media: null,
  };
  const rows = peers.map((id, index) => ({
    ...base,
    id: crypto.randomUUID(),
    peer: { id, handle: `peer${index}`, avatar: null },
    own: index === 0,
    sequence: index + 1,
    text: `latest${index}`,
    displayText: `latest${index}`,
  }));
  let queries = 0;
  const previews = await readDmDirectoryPreviews({
    peers,
    guard: () => {},
    cached: (peer) =>
      Promise.resolve({ items: rows.filter((row) => row.peer.id === peer) }),
    states: (own) => {
      queries++;
      assert.deepEqual(own, [rows[0]!.id]);
      return Promise.resolve([{ id: rows[0]!.id, received: true, read: true }]);
    },
  });
  assert.equal(queries, 1);
  assert.equal(previews.get(peers[0]!)?.read, true);
  assert.equal(previews.get(peers[1]!)?.text, 'latest1');
  assert.equal(previews.get(peers[1]!)?.delivery, undefined);
});

await test('a verified preview publishes immediately and an older list response cannot overwrite it', async () => {
  const stale = deferred<Map<string, ReturnType<typeof conversationPreview>>>();
  const current =
    deferred<Map<string, ReturnType<typeof conversationPreview>>>();
  const frames: string[] = [];
  let calls = 0;
  const loader = new ConversationPreviewLoader({
    load: () => (++calls === 1 ? stale.promise : current.promise),
    changed: () => frames.push(loader.values.get('peer')?.text ?? ''),
  });
  const older = conversationPreview({
    id: 'old',
    sequence: 1,
    kind: 'text',
    text: 'old',
    displayText: 'old',
    own: false,
  });
  const latest = { ...older, id: 'new', sequence: 2, text: 'latest' };
  loader.publish('peer', older);
  const loading = loader.refresh(['peer', 'other']);
  loader.publish('peer', latest);
  assert.equal(loader.values.get('peer')?.text, 'latest');
  stale.resolve(new Map([['peer', older]]));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(loader.values.get('peer')?.text, 'latest');
  assert.equal(calls, 2);
  current.resolve(
    new Map([
      ['peer', latest],
      ['other', older],
    ]),
  );
  await loading;
  assert.deepEqual(frames, ['old', 'latest', 'latest']);
  assert.equal(loader.values.get('other')?.text, 'old');
});

await test('an empty verified window cannot be resurrected by an older list read and a real list failure clears direct previews', async () => {
  const held = deferred<Map<string, ReturnType<typeof conversationPreview>>>();
  const preview = conversationPreview({
    id: 'old',
    kind: 'text',
    text: 'old',
    displayText: 'old',
    own: false,
  });
  let calls = 0;
  const loader = new ConversationPreviewLoader({
    load: () => (++calls === 1 ? held.promise : Promise.resolve(new Map())),
    changed: () => {},
  });
  loader.publish('peer', preview);
  const loading = loader.refresh(['peer']);
  loader.publish('peer', null);
  held.resolve(new Map([['peer', preview]]));
  await loading;
  assert.equal(loader.values.size, 0);
  const failure =
    deferred<Map<string, ReturnType<typeof conversationPreview>>>();
  const failed = new ConversationPreviewLoader({
    load: () => failure.promise,
    changed: () => {},
  });
  const pending = failed.refresh(['peer']);
  failed.publish('peer', preview);
  failure.reject(new Error('Current authorization denied'));
  await pending;
  assert.equal(failed.failed, true);
  assert.equal(failed.values.size, 0);
});

await test('deferred list requests coalesce and omit the selected verified peer before any network read', async () => {
  let available = false;
  const requests: string[][] = [];
  const latest = conversationPreview({
    id: 'selected-message',
    sequence: 2,
    kind: 'text',
    text: 'Verified selected history',
    displayText: 'Verified selected history',
    own: false,
  });
  const loader = new ConversationPreviewLoader({
    available: () => available,
    exclude: () => ['selected'],
    load: (peers) => {
      requests.push([...peers]);
      return Promise.resolve(new Map([['other', latest]]));
    },
    changed: () => {},
  });
  await loader.refresh(['selected', 'obsolete']);
  await loader.refresh(['selected']);
  loader.publish('selected', latest);
  assert.equal(requests.length, 0);
  available = true;
  loader.resume();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(
    requests.length,
    0,
    'Selected-only updates need no second lookup or decryption',
  );
  assert.equal(loader.values.get('selected'), latest);
  await loader.refresh(['selected', 'other']);
  assert.deepEqual(requests, [['other']]);
  assert.equal(loader.values.get('selected'), latest);
  assert.equal(loader.values.get('other'), latest);
});

await test('an active preview read settles but cannot start its queued replacement ahead of visible verification', async () => {
  const first = deferred<Map<string, ReturnType<typeof conversationPreview>>>();
  let available = true;
  const requests: string[][] = [];
  const loader = new ConversationPreviewLoader({
    available: () => available,
    load: (peers) => {
      requests.push([...peers]);
      return requests.length === 1 ? first.promise : Promise.resolve(new Map());
    },
    changed: () => {},
  });
  const pending = loader.refresh(['first']);
  available = false;
  await loader.refresh(['superseded']);
  await loader.refresh(['latest']);
  first.resolve(new Map());
  await pending;
  assert.deepEqual(requests, [['first']]);
  available = true;
  loader.resume();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(requests, [['first'], ['latest']]);
});

await test('session invalidation drops a deferred list refresh without reviving it on resume', async () => {
  let available = false,
    requests = 0;
  const loader = new ConversationPreviewLoader({
    available: () => available,
    load: () => {
      requests++;
      return Promise.resolve(new Map());
    },
    changed: () => {},
  });
  await loader.refresh(['old-session']);
  loader.clear();
  available = true;
  loader.resume();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(requests, 0);
});
