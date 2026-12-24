import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiResponseError } from '../src/client/api-response/index.ts';
import { PilotConversations } from '../src/client/openmls-pilot/index.ts';
import type { ConversationPort } from '../src/client/openmls-pilot/index.ts';
import type { VaultAuthority } from '../src/client/vault-authority/index.ts';
import { recoveryProofRequired } from '../src/shared/openmls-pilot/index.ts';
import { translatedError } from '../src/shared/i18n/index.ts';

const authority = {
  session: { accountId: 'synthetic-account', deviceId: 'synthetic-device' },
  directory: 'a'.repeat(64),
} as unknown as VaultAuthority;
const notice = 'Enter your recovery code to open your messages here.';

/** Refuses each activation the way the server answers a wallet-only device. */
function fixture(message: string, status = 403) {
  let asked = 0;
  const port: ConversationPort = {
    runtime: () => {
      asked++;
      return Promise.reject(
        new ApiResponseError({
          operation: 'openmls-recovery',
          status,
          failure: 'http',
          responseType: 'json',
          message,
        }),
      );
    },
    request: () => Promise.reject(new Error('Unexpected request.')),
    publish: () => Promise.reject(new Error('Unexpected publication.')),
  };
  const conversations = new PilotConversations(port);
  const changes: boolean[] = [];
  conversations.recovery.observe((required) => changes.push(required));
  const activate = (target = conversations) =>
    target.activate(authority, AbortSignal.timeout(5_000));
  return { conversations, changes, activate, asked: () => asked };
}

await test('a device that needs the recovery code asks the server once and says so plainly', async () => {
  const f = fixture(recoveryProofRequired);
  const plain = (error: unknown) =>
    error instanceof Error && translatedError(error.message) === notice;
  await assert.rejects(f.activate(), plain);
  // The open chat, pending sends and forks used by backups keep trying.
  await assert.rejects(f.activate(), plain);
  await assert.rejects(f.activate(f.conversations.fork()), plain);
  assert.equal(f.asked(), 1);
  assert.equal(f.conversations.recovery.required, true);
  assert.deepEqual(f.changes, [true]);

  // Entering the code asks at once; only the server's acceptance ends it.
  f.conversations.recovery.release();
  await assert.rejects(f.activate(), plain);
  assert.equal(f.asked(), 2);
  assert.equal(f.conversations.recovery.required, true);
  f.conversations.recovery.accepted();
  assert.deepEqual(f.changes, [true, false]);
});

await test('another account starts without the previous requirement', async () => {
  const f = fixture(recoveryProofRequired);
  await assert.rejects(f.activate());
  f.conversations.fork().clear();
  assert.equal(f.conversations.recovery.required, true);
  f.conversations.clear();
  assert.equal(f.conversations.recovery.required, false);
  await assert.rejects(f.activate());
  assert.equal(f.asked(), 2);
});

await test('other refusals and failures are neither held nor described as a missing code', async () => {
  for (const [message, status] of [
    ['Experimental device is unauthorized.', 403],
    [recoveryProofRequired, 503],
  ] as const) {
    const f = fixture(message, status);
    for (let i = 0; i < 2; i++)
      await assert.rejects(
        f.activate(),
        (error: unknown) => error instanceof ApiResponseError,
      );
    assert.equal(f.asked(), 2);
    assert.equal(f.conversations.recovery.required, false);
  }
});
