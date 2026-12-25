import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { ProtectedHistory } from '../src/client/messages/protected-history.ts';
import type { ProtectedTextView } from '../src/client/openmls-pilot/index.ts';

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
const peer = 'synthetic-peer';
const item: ProtectedTextView = {
  id: 'synthetic-message',
  kind: 'text',
  own: false,
  peer,
  author: peer,
  text: 'Synthetic protected text',
  hash: 'a'.repeat(64),
  sentAt: 1,
  sequence: 1,
  received: true,
};

function fixture(t: TestContext) {
  const reads: string[] = [];
  const signals: AbortSignal[] = [];
  const history = new ProtectedHistory({
    read: (requested, _before, signal) => {
      reads.push(requested);
      signals.push(signal);
      return Promise.resolve({ items: [item], next: null });
    },
    available: () => true,
    changed() {},
    failed: (error) => assert.fail(String(error)),
  });
  t.after(() => history.close());
  const shown = () => history.combine([], peer)?.length;
  return { history, reads, signals, shown };
}

await test('suspended protected messages stay hidden and unread until the same conversation is verified again', async (t) => {
  const f = fixture(t);
  f.history.open(peer);
  await turn();
  assert.equal(f.shown(), 1);

  // Consecutive account events must not forget the suspended conversation.
  f.history.suspend();
  f.history.suspend();
  assert.equal(f.signals[0]?.aborted, true);
  assert.equal(f.shown(), 0);
  await f.history.refresh();
  assert.equal(f.reads.length, 1);

  f.history.verified('another-peer');
  f.history.verified(null);
  assert.equal(f.reads.length, 1);

  f.history.verified(peer);
  await turn();
  assert.deepEqual(f.reads, [peer, peer]);
  assert.equal(f.shown(), 1);
});

await test('leaving a suspended conversation or changing the account forgets it', async (t) => {
  const f = fixture(t);
  f.history.open(peer);
  await turn();
  f.history.suspend();
  f.history.close();
  f.history.verified(peer);
  await turn();
  assert.equal(f.reads.length, 1);
  assert.equal(f.shown(), 0);
});

await test('news during a read is followed by one more read, shared by every request', async (t) => {
  const finish: (() => void)[] = [];
  const history = new ProtectedHistory({
    read: () =>
      new Promise((resolve) =>
        finish.push(() => resolve({ items: [item], next: null })),
      ),
    available: () => true,
    changed() {},
    failed: (error) => assert.fail(String(error)),
  });
  t.after(() => history.close());
  history.open(peer);
  history.hint();
  history.hint();
  const refreshed = history.refresh();
  assert.equal(finish.length, 1);

  finish[0]?.();
  await turn();
  assert.equal(finish.length, 2);
  finish[1]?.();
  await refreshed;
  await turn();
  assert.equal(finish.length, 2);
});

await test('a conversation selected before it is on screen is read as soon as it appears', async (t) => {
  let visible = false,
    reads = 0;
  const history = new ProtectedHistory({
    read: () => {
      reads++;
      return Promise.resolve({ items: [item], next: null });
    },
    available: () => visible,
    changed() {},
    failed: (error) => assert.fail(String(error)),
  });
  t.after(() => history.close());
  history.open(peer);
  await turn();
  assert.equal(reads, 0);

  visible = true;
  history.open(peer);
  await turn();
  assert.equal(reads, 1);
  // Later ordinary publications do not repeat a read already made.
  history.verified(peer);
  await turn();
  assert.equal(reads, 1);
});

await test('a checked kept page shows at once and the full read replaces it', async (t) => {
  let finish: (page: {
    items: ProtectedTextView[];
    next: null;
  }) => void = () => {};
  const history = new ProtectedHistory({
    read: () => new Promise((resolve) => (finish = resolve)),
    instant: () => Promise.resolve([{ ...item, id: 'kept-row' }]),
    available: () => true,
    changed() {},
    failed: (error) => assert.fail(String(error)),
  });
  t.after(() => history.close());
  history.open(peer);
  await turn();
  assert.deepEqual(
    history.combine([], peer)?.map(({ id }) => id),
    ['kept-row'],
  );
  finish({ items: [item], next: null });
  await turn();
  assert.deepEqual(
    history.combine([], peer)?.map(({ id }) => id),
    [item.id],
  );
});

await test('a kept page arriving after the full read never replaces it', async (t) => {
  let late: (items: ProtectedTextView[]) => void = () => {};
  const history = new ProtectedHistory({
    read: () => Promise.resolve({ items: [item], next: null }),
    instant: () => new Promise((resolve) => (late = resolve)),
    available: () => true,
    changed() {},
    failed: (error) => assert.fail(String(error)),
  });
  t.after(() => history.close());
  history.open(peer);
  await turn();
  late([{ ...item, id: 'stale-row' }]);
  await turn();
  assert.deepEqual(
    history.combine([], peer)?.map(({ id }) => id),
    [item.id],
  );
});
