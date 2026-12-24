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
