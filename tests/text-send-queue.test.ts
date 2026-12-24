import type { TextTransmitResult } from '../src/client/text-send/index.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TextSendQueue } from '../src/client/text-send/index.ts';
import type { TextDraft } from '../src/client/text-send/index.ts';
import { deferred } from './fixtures/deferred.ts';

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
const draft = (id: string): TextDraft => ({
  id,
  peer: 'captured-recipient',
  text: `Synthetic ${id}`,
});

await test('an explicit retry resumes a recovered durable draft without requiring a new Enter or a new message ID', async (t) => {
  let sends = 0;
  const q = new TextSendQueue({
    save: () => Promise.reject(new Error('No new draft should be saved.')),
    available: () => true,
    transmit: () => {
      sends++;
      return Promise.resolve({ ok: true, more: false });
    },
    changed: () => {},
    failed: (error) => {
      throw error;
    },
  });
  t.after(() => q.reset());
  assert.equal(sends, 0);
  q.retry();
  await turn();
  assert.equal(sends, 1);
  assert.equal(q.unsaved, false);
});

await test('offline drafts save locally and a failed transfer does not spin; explicit new input resumes the durable queue', async (t) => {
  let online = false,
    sends = 0;
  const q = new TextSendQueue({
    save: () => Promise.resolve(),
    available: () => online,
    transmit: () => {
      sends++;
      return Promise.resolve({ ok: false, more: true });
    },
    changed: () => {},
    failed: (error) => {
      throw error;
    },
  });
  t.after(() => q.reset());
  q.enqueue(draft('offline'));
  await turn();
  assert.equal(q.unsaved, false);
  assert.equal(sends, 0);
  online = true;
  q.resume();
  await turn();
  for (let n = 0; n < 20; n++) q.resume();
  await turn();
  assert.equal(sends, 1);
  q.enqueue(draft('explicit-next'));
  await turn();
  assert.equal(sends, 2);
});

await test('admission captures its recipient and reports the admitted and saved draft lifecycle', async (t) => {
  const held = deferred<void>(),
    saved: string[] = [],
    phases: string[] = [];
  const q = new TextSendQueue({
    draftChanged: (_draft, phase) => phases.push(phase),
    save: async (value) => {
      await held.promise;
      saved.push(value.peer);
    },
    available: () => false,
    transmit: () => Promise.resolve({ ok: true, more: false }),
    changed: () => {},
    failed: (error) => {
      throw error;
    },
  });
  t.after(() => q.reset());
  const input = draft('captured');
  q.enqueue(input);
  input.peer = 'different-current-contact';
  held.resolve();
  await turn();
  assert.deepEqual(saved, ['captured-recipient']);
  assert.deepEqual(phases, ['admitted', 'saved']);
});

await test('rapid texts save in FIFO order while transmission waits, without dropping the next drafts', async (t) => {
  const held = deferred<{ ok: boolean; more: boolean }>(),
    saved: string[] = [];
  let transmissions = 0;
  const q = new TextSendQueue({
    save: (value) => {
      saved.push(value.id);
      return Promise.resolve();
    },
    transmit: () => {
      transmissions++;
      return transmissions === 1
        ? held.promise
        : Promise.resolve({ ok: true, more: false });
    },
    available: () => true,
    changed: () => {},
    failed: (error) => {
      throw error;
    },
  });
  t.after(() => q.reset());
  q.enqueue(draft('a'));
  await turn();
  q.enqueue(draft('b'));
  q.enqueue(draft('c'));
  await turn();
  assert.deepEqual(saved, ['a', 'b', 'c']);
  assert.equal(q.unsaved, false);
  assert.equal(transmissions, 1);
  held.resolve({ ok: true, more: false });
  await turn();
  assert.equal(
    transmissions,
    2,
    'Drafts saved during the first transfer need another turn.',
  );
});

await test('a save failure retains the original ID and remaining texts, without an automatic retry loop', async (t) => {
  const ids: string[] = [],
    errors: unknown[] = [];
  let failed = true;
  const q = new TextSendQueue({
    save: (value) => {
      ids.push(value.id);
      return failed
        ? Promise.reject(new Error('Synthetic storage failure'))
        : Promise.resolve();
    },
    transmit: () => Promise.resolve({ ok: true, more: false }),
    available: () => true,
    changed: () => {},
    failed: (error) => errors.push(error),
  });
  t.after(() => q.reset());
  q.enqueue(draft('a'));
  q.enqueue(draft('b'));
  await turn();
  q.resume();
  await turn();
  assert.deepEqual(ids, ['a']);
  assert.equal(q.unsaved, true);
  assert.equal(errors.length, 1);
  failed = false;
  q.retry();
  await turn();
  assert.deepEqual(ids, ['a', 'a', 'b']);
});

await test('session replacement cancels queued plaintext and old completions cannot publish or dequeue the next session', async (t) => {
  const held = deferred<void>(),
    ids: string[] = [];
  let sends = 0;
  const q = new TextSendQueue({
    save: (value) => {
      ids.push(value.id);
      return value.id === 'old' ? held.promise : Promise.resolve();
    },
    transmit: () => {
      sends++;
      return Promise.resolve({ ok: true, more: false });
    },
    available: () => true,
    changed: () => {},
    failed: (error) => {
      throw error;
    },
  });
  t.after(() => q.reset());
  q.enqueue(draft('old'));
  q.enqueue(draft('cancelled'));
  q.reset();
  q.enqueue(draft('new'));
  held.resolve();
  await turn();
  assert.deepEqual(ids, ['old', 'new']);
  assert.equal(sends, 1);
  assert.equal(q.unsaved, false);
});

await test('admission is bounded and typing defers background reads for one quiet window', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const held = deferred<void>();
  let changes = 0;
  const q = new TextSendQueue({
    save: () => held.promise,
    transmit: () => Promise.resolve({ ok: false, more: true }),
    available: () => true,
    changed: () => {
      changes++;
    },
    failed: (error) => {
      throw error;
    },
  });
  t.after(() => q.reset());
  for (let n = 0; n < 32; n++) q.enqueue(draft(String(n)));
  assert.throws(() => q.enqueue(draft('overflow')), /Wait/u);
  assert.equal(q.full, true);
  assert.equal(q.working, true);
  q.reset();
  q.deferBackground();
  assert.equal(q.pending, true);
  assert.equal(
    q.working,
    false,
    'typing alone does not block a handle refresh',
  );
  const before = changes;
  t.mock.timers.tick(1000);
  assert.equal(q.pending, false);
  assert.equal(changes, before + 1);
  held.resolve();
  await turn();
});

await test('public text limits preserve large messages while bounding total unsaved memory', async (t) => {
  const held = deferred<void>();
  const queue = new TextSendQueue({
    maximumTextBytes: 3_000_000,
    maximumQueuedBytes: 8 * 1024 * 1024,
    save: () => held.promise,
    available: () => false,
    transmit: () => Promise.resolve({ ok: true, more: false }),
    changed: () => {},
    failed: () => assert.fail('Unexpected save failure'),
  });
  t.after(() => queue.reset());
  queue.enqueue({
    id: 'large-one',
    peer: 'public',
    text: 'a'.repeat(3_000_000),
  });
  queue.enqueue({
    id: 'large-two',
    peer: 'public',
    text: 'b'.repeat(3_000_000),
  });
  assert.throws(() =>
    queue.enqueue({
      id: 'over-budget',
      peer: 'public',
      text: 'c'.repeat(3_000_000),
    }),
  );
  assert.throws(() =>
    queue.enqueue({
      id: 'over-message',
      peer: 'public',
      text: 'd'.repeat(3_000_001),
    }),
  );
  held.resolve();
  await turn();
  assert.equal(queue.unsaved, false);
  queue.enqueue({
    id: 'after-save',
    peer: 'public',
    text: 'e'.repeat(3_000_000),
  });
  await turn();
  assert.equal(queue.unsaved, false);
});

await test('a synchronous resume in changed observes one transmission, and deferred admission does not spin', async (t) => {
  let calls = 0;
  let ready = true;
  const q = new TextSendQueue({
    save: () => Promise.resolve(),
    available: () => ready,
    transmit: () => {
      calls++;
      ready = false;
      return Promise.resolve({ ok: false, deferred: true, more: true });
    },
    changed: () => q.resume(),
    failed: (error) => {
      throw error;
    },
  });
  t.after(() => q.reset());
  q.enqueue(draft('deferred'));
  await turn();
  assert.equal(calls, 1);
  assert.equal(q.working, true);
  ready = true;
  q.resume('receipt-settled');
  await turn();
  assert.equal(calls, 2);
});

for (const reset of [false, true]) {
  await test(`a wakeup before deferred admission settles is retained across reset=${reset}`, async (t) => {
    const gate = deferred<TextTransmitResult>();
    let available = true,
      calls = 0;
    const q = new TextSendQueue({
      save: () => Promise.resolve(),
      available: () => available,
      changed: () => q.resume(),
      failed: (error) => {
        throw error;
      },
      transmit: () => {
        calls++;
        if (calls === 1) {
          available = false;
          return gate.promise;
        }
        return Promise.resolve({ ok: true, more: false });
      },
    });
    t.after(() => q.reset());
    q.enqueue(draft('first'));
    await turn();
    assert.equal(calls, 1);
    if (reset) {
      q.reset();
      q.enqueue(draft('new-account'));
    }
    available = true;
    q.resume('maintenance-released');
    gate.resolve({ ok: false, deferred: true, more: true });
    await turn();
    assert.equal(calls, 2);
    assert.equal(q.working, false);
  });
}

await test('a retry asked while a transmission runs survives the refusal that transmission brings back', async (t) => {
  const running = deferred<TextTransmitResult>();
  const failures: unknown[] = [];
  let sends = 0;
  const q = new TextSendQueue({
    save: () => Promise.resolve(),
    available: () => true,
    transmit: () => {
      sends++;
      return sends === 1
        ? running.promise
        : Promise.reject(new Error('Still refused.'));
    },
    changed: () => {},
    failed: (error) => failures.push(error),
  });
  t.after(() => q.reset());
  q.enqueue(draft('waiting'));
  await turn();
  assert.equal(sends, 1);
  q.retry();
  running.reject(new Error('Refused before the recipient was ready.'));
  await turn();
  await turn();
  assert.equal(sends, 2);
  for (let n = 0; n < 20; n++) q.resume();
  await turn();
  assert.equal(sends, 2, 'The second refusal waits for a new announcement.');
  assert.equal(failures.length, 2);
});
