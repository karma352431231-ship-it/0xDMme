import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RefusedSends } from '../src/client/messages/refused-sends.ts';

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

function subject(pending: () => Promise<readonly unknown[]>) {
  const asked: string[] = [],
    failures: unknown[] = [];
  const sends = new RefusedSends({
    pending,
    queues: ['media', 'marks', 'texts'].map((name) => ({
      retry: () => asked.push(name),
    })),
    groups: { retryRefused: () => asked.push('groups') },
    failed: (error) => failures.push(error),
  });
  return { sends, asked, failures };
}

await test('each announcement gives the kept messages one new attempt', async () => {
  const f = subject(() => Promise.resolve([{ id: 'kept' }]));
  f.sends.recipientsChanged();
  await turn();
  assert.deepEqual(f.asked, ['groups', 'media', 'marks', 'texts']);
});

await test('an announcement starts no private send when nothing waits or the outbox cannot be read', async () => {
  const empty = subject(() => Promise.resolve([]));
  empty.sends.recipientsChanged();
  await turn();
  assert.deepEqual(empty.asked, ['groups']);
  const locked = subject(() => Promise.reject(new Error('Locked.')));
  locked.sends.recipientsChanged();
  await turn();
  assert.deepEqual(locked.asked, ['groups']);
  assert.equal(locked.failures.length, 1);
});
