import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ProtectedInstantPages } from '../src/client/messages/protected-instant.ts';
import type { ProtectedTextView } from '../src/client/openmls-pilot/index.ts';

const peer = 'synthetic-peer';
function row(id: string, relation?: string): ProtectedTextView {
  return {
    id,
    kind: 'text',
    own: true,
    peer,
    author: 'synthetic-own',
    text: `Synthetic ${id}`,
    hash: 'a'.repeat(64),
    sentAt: 1,
    sequence: 1,
    received: true,
    ...(relation ? { relation: { id: relation, type: 'edit' } } : {}),
  } as ProtectedTextView;
}

function fixture(present: (rows: readonly string[]) => Promise<string[]>) {
  const asked: (readonly string[])[] = [];
  const pages = new ProtectedInstantPages({
    kept: (peers) =>
      Promise.resolve(
        new Map(
          peers
            .filter((value) => value === peer)
            .map((value) => [
              value,
              [row('kept'), row('deleted'), row('edit', 'deleted')],
            ]),
        ),
      ),
    present: async (rows) => {
      asked.push(rows);
      return new Set(await present(rows));
    },
  });
  return { pages, asked };
}

await test('a conversation opens from its kept rows minus those the server no longer names', async () => {
  const f = fixture(() => Promise.resolve(['kept', 'edit']));
  f.pages.prepare([peer, 'without-copy']);
  // Opening during the early check waits for it instead of asking again.
  const shown = await f.pages.page(peer);
  assert.deepEqual(
    shown?.map(({ id }) => id),
    ['kept'],
    'a deleted message and its edit both stay hidden',
  );
  assert.equal(f.asked.length, 1);
  assert.equal(await f.pages.page('without-copy'), null);
  assert.equal(f.asked.length, 1, 'no copy, no request');
});

await test('a check is used only briefly, and an unchecked page is never shown', async (t) => {
  let answer: () => Promise<string[]> = () => Promise.resolve(['kept']);
  const f = fixture(() => answer());
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  assert.equal((await f.pages.page(peer))?.length, 1);
  t.mock.timers.tick(20_000);
  answer = () => Promise.reject(new Error('offline'));
  assert.equal(await f.pages.page(peer), null);
  assert.equal(f.asked.length, 2);
});

await test('a check answered after the session changed is discarded', async () => {
  let release: (rows: string[]) => void = () => {};
  const f = fixture(
    () => new Promise<string[]>((resolve) => (release = resolve)),
  );
  const pending = f.pages.page(peer);
  await new Promise<void>((resolve) => setImmediate(resolve));
  f.pages.clear();
  release(['kept']);
  assert.equal(await pending, null);
});
