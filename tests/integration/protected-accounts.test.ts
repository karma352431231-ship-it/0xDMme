import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createProtectedMessaging } from '../../src/server/openmls-pilot/index.ts';
import {
  admissionPacket,
  messagePair,
  messageUser,
} from '../fixtures/message-allocation-database.ts';
import type { MessageUser } from '../fixtures/message-allocation-database.ts';
import { messageReceiptFixture } from '../fixtures/message-receipt-database.ts';
import type { MessageReceiptFixture } from '../fixtures/message-receipt-database.ts';
import { protectedHash as hash } from '../fixtures/protected-storage-database.ts';

/** Protection for a list of accounts over the real stores. Signatures and
 * encryption are covered by the assembled scenario. */
function protect(c: MessageReceiptFixture, listed: MessageUser[]) {
  const ids = new Set(listed.map(({ session }) => session.accountId));
  return createProtectedMessaging({
    accounts: { includes: (id) => ids.has(id) },
    pool: c.pool,
    verify: () => false,
    contacts: c.db.contacts,
    devices: c.db.devices,
    groups: c.db.groups,
    groupMessages: c.db.groupMessages,
    viewOnce: c.db.viewOnce,
    daily: c.db.daily,
    status: c.db.statuses,
    messages: c.db.messages,
    backups: c.db.backups,
  });
}

await test('a protected account list leaves everyone else on the current app', async (t) => {
  const c = await messageReceiptFixture(t);
  const pair = await messagePair(c);
  const { sender: listed, recipient: outside } = pair;
  const { recipient: partner } = await messagePair(c, await messageUser(c));
  const send = (from: MessageUser, to: MessageUser) =>
    c.db.messages.admit(
      from,
      admissionPacket({ sender: from, recipient: to }),
      hash,
    );
  const accepted = admissionPacket(pair);
  await c.db.messages.admit(listed, accepted, hash);
  const operate = protect(c, [listed, partner]);

  await t.test(
    'an outside account keeps sending, also to a listed one',
    async () => {
      await send(outside, listed);
    },
  );
  await t.test('a listed account cannot use the earlier format', async () => {
    await assert.rejects(send(listed, outside), {
      status: 409,
      message: 'A new version is ready.',
    });
    // An answer lost before the change is still confirmed.
    assert.deepEqual(await c.db.messages.admit(listed, accepted, hash), {
      status: 'accepted',
      hash,
    });
  });
  await t.test('a listed account cannot write to an outside one', () =>
    assert.rejects(
      operate(listed.session, {
        operation: 'archive-material',
        directory: listed.directory,
        peer: outside.session.accountId,
      }),
      {
        status: 409,
        message:
          'Someone in this conversation cannot receive protected messages yet.',
      },
    ),
  );
  await t.test('an outside account has no protected operations', () =>
    assert.rejects(
      operate(outside.session, {
        operation: 'archive-material',
        directory: outside.directory,
        peer: listed.session.accountId,
      }),
      {
        status: 403,
        message: 'Message protection is not available for this account yet.',
      },
    ),
  );
  await t.test('each author keeps their own story audience', async () => {
    await c.inspector.query(
      'INSERT INTO hash_talk.contact_controls(account_id,revision) SELECT unnest($1::uuid[]),1 ON CONFLICT(account_id) DO UPDATE SET revision=1',
      [[listed, outside].map(({ session }) => session.accountId)],
    );
    // An app from before protection learns at once that it must be updated.
    await assert.rejects(c.db.statuses.begin(listed, crypto.randomUUID()), {
      status: 409,
      message: 'A new version is ready.',
    });
    const audience = async (author: MessageUser) => {
      const id = crypto.randomUUID();
      await c.db.statuses.begin(
        author,
        id,
        author === listed ? { protected: true } : {},
      );
      return c.db.statuses.contactsPage(author, {
        id,
        after: null,
      }) as Promise<{
        accounts: string[];
      }>;
    };
    assert.ok(
      (await audience(outside)).accounts.includes(listed.session.accountId),
    );
    // The outside contact has no protected keys, so this story skips them.
    assert.deepEqual((await audience(listed)).accounts, []);
  });
});
