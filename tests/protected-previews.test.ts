import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ConversationPreview } from '../src/client/conversation-preview/index.ts';
import { protectedMessageView } from '../src/client/messages/protected-history.ts';
import {
  accountProtectedPreviews,
  ProtectedPreviews,
} from '../src/client/messages/protected-previews.ts';
import type {
  PilotConversations,
  ProtectedTextView,
} from '../src/client/openmls-pilot/index.ts';
import type {
  VaultAccess,
  VaultAuthority,
} from '../src/client/vault-authority/index.ts';
import { AccountError } from '../src/shared/account/index.ts';
import { encodeDailyText } from '../src/shared/daily/index.ts';

const words = (text: string) =>
  encodeDailyText({ text, reply: null, forwarded: false });
const preview = (id: string, sequence: number): ConversationPreview => ({
  id,
  sequence,
  text: `Earlier ${id}`,
  own: false,
  read: false,
});
const row = (input: Partial<ProtectedTextView>): ProtectedTextView => ({
  id: 'protected',
  kind: 'text',
  text: words('Protected words'),
  hash: 'a'.repeat(64),
  sentAt: 1,
  sequence: 5,
  author: 'ana',
  own: false,
  peer: 'ana',
  received: true,
  ...input,
});
const others = (rows: [string, ConversationPreview][] = []) =>
  Promise.resolve(new Map(rows));
function fixture(rows: Map<string, ProtectedTextView[]>) {
  const calls: string[] = [];
  const f = {
    calls,
    rows,
    revision: '5',
    read: new Set<string>(),
    failing: false,
    previews: undefined as unknown as ProtectedPreviews,
  };
  f.previews = new ProtectedPreviews({
    latest: (peers) => {
      if (f.failing) return Promise.reject(new Error('Unavailable'));
      return Promise.resolve(
        peers
          .filter((peer) => rows.get(peer)?.length)
          .map((peer) => ({
            peer,
            id: rows.get(peer)![0]!.id,
            revision: f.revision,
            newest: true,
          })),
      );
    },
    read: (peer) => {
      calls.push(peer);
      return Promise.resolve(rows.get(peer)!);
    },
    receipts: (ids) =>
      Promise.resolve(new Set(ids.filter((id) => f.read.has(id)))),
    more: () => calls.push('more'),
  });
  return f;
}

await test('the newest message of either format names the conversation', async () => {
  const f = fixture(new Map([['ana', [row({})]]]));
  const older = await f.previews.merge(
    ['ana', 'bia'],
    others([
      ['ana', preview('old', 4)],
      ['bia', preview('only', 9)],
    ]),
  );
  assert.equal(older.get('ana')?.text, 'Protected words');
  assert.equal(older.get('bia')?.id, 'only');
  const newer = await f.previews.merge(
    ['ana'],
    others([['ana', preview('new', 6)]]),
  );
  assert.equal(newer.get('ana')?.id, 'new');
  assert.deepEqual(f.calls, ['ana'], 'An unchanged message is not read again');
});
await test('an edit, a receipt and a removal each reach the list', async () => {
  const f = fixture(new Map([['ana', [row({ own: true })]]]));
  await f.previews.merge(['ana'], others());
  f.revision = '7';
  f.rows.get('ana')!.push(
    row({
      id: 'edit',
      own: true,
      sequence: 7,
      text: words('Corrected words'),
      relation: {
        id: 'protected',
        type: 'edit',
        hash: 'a'.repeat(64),
        author: 'ana',
      },
    }),
  );
  f.read.add('protected');
  const edited = await f.previews.merge(['ana'], others());
  assert.equal(edited.get('ana')?.text, 'Corrected words');
  assert.equal(edited.get('ana')?.read, true);
  f.rows.set('ana', []);
  const removed = await f.previews.merge(
    ['ana'],
    others([['ana', preview('old', 4)]]),
  );
  assert.equal(removed.get('ana')?.id, 'old');
});
await test('a failure keeps the other rows and a large list continues in turns', async () => {
  const peers = Array.from({ length: 10 }, (_, index) => `peer-${index}`);
  const f = fixture(
    new Map(peers.map((peer) => [peer, [row({ id: peer, peer })]])),
  );
  assert.equal((await f.previews.merge(peers, others())).size, 8);
  assert.equal(f.calls.at(-1), 'more');
  assert.equal((await f.previews.merge(peers, others())).size, 10);
  assert.equal(f.calls.filter((call) => call !== 'more').length, 10);
  f.previews.clear();
  f.failing = true;
  const ordinary = new Map([['peer-0', preview('old', 4)]]);
  assert.deepEqual(
    await f.previews.merge(peers, Promise.resolve(ordinary)),
    ordinary,
  );
});

await test('an open conversation keeps its row, and news elsewhere rereads the list once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(new Map([['ana', [row({})]]]));
  f.previews.observe('ana', [protectedMessageView(row({}))]);
  assert.equal(
    f.previews.newest('ana', preview('old', 4))?.text,
    'Protected words',
  );
  const news = async () => {
    f.previews.follow(() => ['ana']);
    f.previews.follow(() => ['ana']);
    t.mock.timers.tick(1000);
    await new Promise((resolve) => setImmediate(resolve));
  };
  await news();
  assert.deepEqual(f.calls, [], 'Nothing new, nothing reread');
  f.revision = '8';
  await news();
  assert.deepEqual(f.calls, ['more']);
  f.previews.observe('ana', null);
  assert.equal(f.previews.newest('ana', preview('old', 4))?.id, 'old');
});
await test('a kept page answers for a row only with the same message at the same revision', async () => {
  const cases = [
    {
      name: 'same message and revision',
      id: 'protected',
      revision: '5',
      read: false,
    },
    { name: 'another newest message', id: 'newer', revision: '5', read: true },
    { name: 'an edit since', id: 'protected', revision: '7', read: true },
  ];
  for (const c of cases) {
    const calls: string[] = [];
    const kept = [row({ text: words('Kept words') })];
    const previews = new ProtectedPreviews({
      latest: (peers) =>
        Promise.resolve(
          peers.map((peer) => ({
            peer,
            id: c.id,
            revision: c.revision,
            newest: true,
          })),
        ),
      read: (peer) => {
        calls.push(peer);
        return Promise.resolve([
          row({ id: c.id, sequence: Number(c.revision) }),
        ]);
      },
      kept: () => Promise.resolve(new Map([['ana', kept]])),
      receipts: () => Promise.resolve(new Set()),
      more() {},
    });
    const merged = await previews.merge(['ana'], others());
    assert.equal(calls.length > 0, c.read, c.name);
    assert.equal(
      merged.get('ana')?.text,
      c.read ? 'Protected words' : 'Kept words',
      c.name,
    );
  }
});

/** Each question to the server waits until the test answers it. */
function pendingLatest(newest = true) {
  const early: string[][] = [];
  const answers: ((ids: string[]) => void)[] = [];
  let settled = 0;
  const previews = new ProtectedPreviews({
    latest: (peers) =>
      new Promise((resolve) => {
        answers.push((ids) =>
          resolve(
            ids.map((id) => ({ peer: peers[0]!, id, revision: '5', newest })),
          ),
        );
      }),
    read: () => Promise.reject(new Error('The kept page answers')),
    kept: () => Promise.resolve(new Map([['ana', [row({})]]])),
    receipts: () => Promise.resolve(new Set()),
    more() {},
    early: (rows) => early.push([...rows.keys()]),
    settled: () => settled++,
  });
  return { previews, answers, early, settled: () => settled };
}
await test('rows read ahead serve the list without another question', async () => {
  const f = pendingLatest();
  f.previews.prepare(['ana', 'bia']);
  assert.equal(f.answers.length, 1, 'Asked before the list needs the rows');
  const merged = f.previews.merge(['ana'], others());
  assert.equal(f.settled(), 0);
  f.answers[0]!(['protected']);
  assert.equal((await merged).get('ana')?.text, 'Protected words');
  assert.equal(f.answers.length, 1);
  assert.equal(f.settled(), 1);
  assert.deepEqual(f.early, [['ana']]);
});
await test('a message deleted after the rows were read ahead never reaches the list', async () => {
  const f = pendingLatest();
  f.previews.prepare(['ana']);
  f.previews.outdated();
  const merged = f.previews.merge(['ana'], others());
  assert.equal(f.answers.length, 2, 'News asks again');
  f.answers[1]!([]);
  f.answers[0]!(['protected']);
  assert.equal((await merged).get('ana'), undefined);
  assert.equal(f.previews.newest('ana', null), null);
  assert.deepEqual(f.early, []);
});
await test('news withdraws an early row the list read already waits for', async () => {
  const f = pendingLatest();
  f.previews.prepare(['ana']);
  const merged = f.previews.merge(['ana'], others());
  f.previews.outdated();
  f.answers[0]!(['protected']);
  await merged;
  assert.deepEqual(f.early, []);
});
await test('a row waits for the list when the other format has a newer message', async () => {
  const f = pendingLatest(false);
  f.previews.prepare(['ana']);
  f.answers[0]!(['protected']);
  const merged = await f.previews.merge(
    ['ana'],
    others([['ana', preview('new', 6)]]),
  );
  assert.equal(merged.get('ana')?.id, 'new');
  assert.deepEqual(f.early, []);
});
await test('a list waiting for an overtaken read shows the newer one', async () => {
  const f = pendingLatest();
  f.previews.prepare(['ana']);
  const merged = f.previews.merge(['ana'], others());
  f.previews.prepare(['ana']);
  f.answers[0]!([]);
  await new Promise((resolve) => setImmediate(resolve));
  f.answers[1]!(['protected']);
  assert.equal((await merged).get('ana')?.text, 'Protected words');
});
await test('rows read ahead long ago are asked again', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const f = pendingLatest();
  f.previews.prepare(['ana']);
  t.mock.timers.tick(5000);
  const merged = f.previews.merge(['ana'], others());
  assert.equal(f.answers.length, 2);
  f.answers[1]!(['protected']);
  await merged;
});

await test('kept rows show before a conversation that needs a full read', async () => {
  const early: string[] = [];
  let answer: (rows: ProtectedTextView[]) => void = () => {};
  let revision = '5';
  const previews = new ProtectedPreviews({
    latest: () =>
      Promise.resolve([
        { peer: 'ana', id: 'protected', revision: '5', newest: true },
        { peer: 'bia', id: 'news', revision, newest: true },
      ]),
    read: () => new Promise((resolve) => (answer = resolve)),
    kept: () => Promise.resolve(new Map([['ana', [row({})]]])),
    receipts: () => Promise.resolve(new Set()),
    more() {},
    early: (rows) =>
      early.push([...rows].map(([peer, { id }]) => `${peer}:${id}`).join()),
  });
  const turn = () => new Promise((resolve) => setImmediate(resolve));
  const news = (sequence: number) => [
    row({ id: 'news', peer: 'bia', sequence }),
  ];
  previews.prepare(['ana', 'bia']);
  await turn();
  assert.deepEqual(early, ['ana:protected']);
  answer(news(5));
  await turn();
  assert.deepEqual(early, ['ana:protected', 'ana:protected,bia:news']);

  revision = '6';
  previews.prepare(['ana', 'bia']);
  await turn();
  assert.equal(early.at(-1), 'ana:protected', 'A changed row is not shown');
  answer(news(6));
  await turn();
  assert.equal(early.at(-1), 'ana:protected,bia:news');
});
await test('a device that is not enrolled yet is enrolled before its rows are read', async () => {
  const calls: string[] = [];
  let enrolled = false;
  const pilot = {
    latest: () => {
      calls.push('latest');
      return enrolled
        ? Promise.resolve([
            { peer: 'ana', id: 'protected', revision: '5', newest: true },
          ])
        : Promise.reject(new AccountError(403, 'Unauthorized.'));
    },
    activate: () => {
      calls.push('activate');
      enrolled = true;
      return Promise.resolve();
    },
  } as unknown as PilotConversations;
  const authority = {} as VaultAuthority;
  const access = {
    withSigner: (work) => work(authority),
    withVault: (_offline, work) => work(authority),
  } as VaultAccess;
  const previews = accountProtectedPreviews({
    access,
    pilot,
    read: () => Promise.reject(new Error('The kept page answers')),
    kept: () => Promise.resolve(new Map([['ana', [row({})]]])),
    more() {},
    early() {},
  })!;
  const merged = await previews.merge(['ana'], others());
  assert.equal(merged.get('ana')?.text, 'Protected words');
  assert.deepEqual(calls.slice(0, 3), ['latest', 'activate', 'latest']);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.at(-1), 'activate', 'It stays ready to receive');
});
