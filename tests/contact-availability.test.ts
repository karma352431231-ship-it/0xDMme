import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ContactAvailability } from '../src/client/messages/contact-availability.ts';
import { AccountError } from '../src/shared/account/index.ts';
import { updateChatComposer } from '../src/client/chat-ui/index.ts';

function fixture() {
  let changes = 0;
  const contacts = new ContactAvailability(() => {
    changes++;
  });
  return { contacts, changes: () => changes };
}

await test('only a complete approved list marks a missing contact, and approval restores it', () => {
  const { contacts } = fixture();
  const known = ['1', '2'];
  contacts.listed({ known, approved: ['1'], complete: false });
  assert.equal(contacts.unavailable('2'), false);
  contacts.listed({ known, approved: ['1'], complete: true });
  assert.deepEqual(
    known.map((peer) => contacts.unavailable(peer)),
    [false, true],
  );
  contacts.listed({ known: ['1'], approved: ['2'], complete: false });
  assert.equal(contacts.unavailable('2'), false);
});

await test('a refused contact read marks it once; a later accepted read restores it', async () => {
  const { contacts, changes } = fixture();
  const refused = new AccountError(404, 'Synthetic refusal.');
  for (let i = 0; i < 2; i++)
    await assert.rejects(
      contacts.read('1', () => Promise.reject(refused)),
      refused,
    );
  assert.equal(contacts.unavailable('1'), true);
  assert.equal(changes(), 1);
  assert.equal(await contacts.read('1', () => Promise.resolve('ok')), 'ok');
  assert.equal(contacts.unavailable('1'), false);
  assert.equal(changes(), 2);
});

await test('connection, session and server failures never mark a contact', async () => {
  const { contacts, changes } = fixture();
  for (const error of [
    new AccountError(0, 'Synthetic network failure.'),
    new AccountError(401, 'Synthetic ended session.'),
    new AccountError(503, 'Synthetic busy server.'),
    new Error('Synthetic local failure.'),
  ])
    await assert.rejects(contacts.read('1', () => Promise.reject(error)));
  assert.equal(contacts.unavailable('1'), false);
  assert.equal(changes(), 0);
});

for (const unavailable of [true, false])
  await test(`the text field ${unavailable ? 'is disabled for an unavailable contact and keeps its draft' : 'accepts a draft while history loads'}`, () => {
    const text = { value: 'draft', disabled: false };
    const form = {
      dataset: {},
      querySelector: (selector: string) =>
        selector === 'textarea' ? text : null,
      querySelectorAll: () => [],
    };
    updateChatComposer(form as unknown as HTMLElement, {
      blocked: true,
      unavailable,
      recording: false,
      attachment: false,
    });
    assert.deepEqual(text, { value: 'draft', disabled: unavailable });
  });
