import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { recordDatabase } from './fixtures/record-database.ts';
import {
  loadProtectedPage,
  ProtectedPageCopies,
} from '../src/client/messages/protected-reopen.ts';
import { localGet, localPut } from '../src/client/message-storage/index.ts';
import type { ProtectedTextView } from '../src/client/openmls-pilot/index.ts';
import type { VaultAuthority } from '../src/client/vault-authority/index.ts';
import { encodeDailyText } from '../src/shared/daily/index.ts';

const peer = crypto.randomUUID();
const item = (input: Partial<ProtectedTextView> = {}): ProtectedTextView => ({
  id: crypto.randomUUID(),
  kind: 'text',
  text: encodeDailyText({
    text: 'SYNTHETIC PROTECTED SECRET',
    reply: null,
    forwarded: false,
  }),
  hash: 'a'.repeat(64),
  sentAt: 1,
  sequence: 7,
  author: peer,
  own: false,
  peer,
  received: true,
  ...input,
});

async function fixture(t: TestContext) {
  const store = recordDatabase();
  for (const [name, value] of Object.entries({
    indexedDB: store.factory,
    IDBKeyRange: store.range,
  })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  const key = await crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
  const authority: VaultAuthority = {
    session: {
      accountId: crypto.randomUUID(),
      deviceId: crypto.randomUUID(),
      csrf: 'synthetic',
    },
    directory: 'a'.repeat(64),
    epoch: 1,
    events: [],
    offline: false,
    key: () => Promise.resolve(key),
    sign: () => Promise.resolve('synthetic'),
  };
  return { authority, name: `reopen:protected:${peer}` };
}

await test('a kept protected page is ciphertext at rest and opens only for its own contact and device directory', async (t) => {
  const { authority, name } = await fixture(t);
  const copies = new ProtectedPageCopies();
  const page = { items: [item()], next: '3' };
  await copies.save(authority, peer, page);
  assert.deepEqual(await loadProtectedPage(authority, peer), page);
  const raw = await localGet<{ cipher: { bytes: Uint8Array } }>(
    authority.session.accountId,
    name,
  );
  assert.ok(raw);
  assert.equal(
    Buffer.from(raw.cipher.bytes).includes(Buffer.from('SYNTHETIC PROTECTED')),
    false,
  );
  assert.equal(
    await loadProtectedPage({ ...authority, directory: 'b'.repeat(64) }, peer),
    null,
  );
  assert.equal(await loadProtectedPage(authority, crypto.randomUUID()), null);

  // The same rows and marks are not sealed again on every periodic read, and
  // the session answers the next read from memory.
  await localPut(authority.session.accountId, name, raw, 512);
  await copies.save(authority, peer, { ...page });
  assert.deepEqual(
    await localGet(authority.session.accountId, name),
    raw,
    'An unchanged page keeps the existing record',
  );
  const marked = { ...page, items: [{ ...page.items[0]!, received: false }] };
  await copies.save(authority, peer, marked);
  assert.notDeepEqual(await localGet(authority.session.accountId, name), raw);
  assert.deepEqual(await copies.load(authority, peer), marked);
});

await test('pages with a view-once message or with another contact are not kept', async (t) => {
  const { authority } = await fixture(t);
  const viewOnce = encodeDailyText({
    text: '',
    reply: null,
    forwarded: false,
    viewOnce: { hash: 'b'.repeat(64), policy: 'mobile' },
  });
  const refused = [
    { items: [item(), item({ text: viewOnce })], next: null },
    { items: [item({ peer: crypto.randomUUID() })], next: null },
  ];
  for (const page of refused) {
    await new ProtectedPageCopies().save(authority, peer, page);
    assert.equal(await loadProtectedPage(authority, peer), null);
  }
});

await test('a refused page leaves no copy in memory to read the next page from', async (t) => {
  const { authority } = await fixture(t);
  const copies = new ProtectedPageCopies();
  const kept = { items: [item()], next: null };
  await copies.save(authority, peer, kept);
  const viewOnce = encodeDailyText({
    text: '',
    reply: null,
    forwarded: false,
    viewOnce: { hash: 'b'.repeat(64), policy: 'mobile' },
  });
  await copies.save(authority, peer, {
    items: [...kept.items, item({ text: viewOnce })],
    next: null,
  });
  // The stored copy, without the view-once message, is the base again.
  assert.deepEqual(await copies.load(authority, peer), kept);
});
