import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ConversationPreview } from '../src/client/conversation-preview/index.ts';
import { protectedMessageView } from '../src/client/messages/protected-history.ts';
import { ProtectedPreviews } from '../src/client/messages/protected-previews.ts';
import type { ProtectedTextView } from '../src/client/openmls-pilot/index.ts';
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
    new Map([
      ['ana', preview('old', 4)],
      ['bia', preview('only', 9)],
    ]),
  );
  assert.equal(older.get('ana')?.text, 'Protected words');
  assert.equal(older.get('bia')?.id, 'only');
  const newer = await f.previews.merge(
    ['ana'],
    new Map([['ana', preview('new', 6)]]),
  );
  assert.equal(newer.get('ana')?.id, 'new');
  assert.deepEqual(f.calls, ['ana'], 'An unchanged message is not read again');
});
await test('an edit, a receipt and a removal each reach the list', async () => {
  const f = fixture(new Map([['ana', [row({ own: true })]]]));
  await f.previews.merge(['ana'], new Map());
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
  const edited = await f.previews.merge(['ana'], new Map());
  assert.equal(edited.get('ana')?.text, 'Corrected words');
  assert.equal(edited.get('ana')?.read, true);
  f.rows.set('ana', []);
  const removed = await f.previews.merge(
    ['ana'],
    new Map([['ana', preview('old', 4)]]),
  );
  assert.equal(removed.get('ana')?.id, 'old');
});
await test('a failure keeps the other rows and a large list continues in turns', async () => {
  const peers = Array.from({ length: 10 }, (_, index) => `peer-${index}`);
  const f = fixture(
    new Map(peers.map((peer) => [peer, [row({ id: peer, peer })]])),
  );
  assert.equal((await f.previews.merge(peers, new Map())).size, 8);
  assert.equal(f.calls.at(-1), 'more');
  assert.equal((await f.previews.merge(peers, new Map())).size, 10);
  assert.equal(f.calls.filter((call) => call !== 'more').length, 10);
  f.previews.clear();
  f.failing = true;
  const ordinary = new Map([['peer-0', preview('old', 4)]]);
  assert.deepEqual(await f.previews.merge(peers, ordinary), ordinary);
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
          peers.map((peer) => ({ peer, id: c.id, revision: c.revision })),
        ),
      read: (peer) => {
        calls.push(peer);
        return Promise.resolve([
          row({ id: c.id, sequence: Number(c.revision) }),
        ]);
      },
      kept: () => Promise.resolve(kept),
      receipts: () => Promise.resolve(new Set()),
      more() {},
    });
    const merged = await previews.merge(['ana'], new Map());
    assert.equal(calls.length > 0, c.read, c.name);
    assert.equal(
      merged.get('ana')?.text,
      c.read ? 'Protected words' : 'Kept words',
      c.name,
    );
  }
});
