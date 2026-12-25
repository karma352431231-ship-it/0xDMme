import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AccountService } from '../src/server/account/service.ts';
import type {
  AuthenticationStore,
  SocialContext,
} from '../src/server/database/index.ts';
import { readMessageProtection } from '../src/server/message-protection/index.ts';
import { createProtectedHandlePolicy } from '../src/server/openmls-pilot/handle-identity.ts';
import { everyAccount } from '../src/server/openmls-pilot/index.ts';
import type { ProtectedAccounts } from '../src/server/openmls-pilot/index.ts';
import { requireProtectedAdmission } from '../src/server/openmls-pilot/protected-admission.ts';

const listed = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const list = {
  HASH_TALK_MESSAGE_PROTECTION: 'accounts',
  HASH_TALK_MESSAGE_PROTECTION_ACCOUNTS: listed,
};

function earlierFormats(accounts: ProtectedAccounts) {
  const admissions = new Map<string, (sender: string) => Promise<void>>();
  const store = (name: string) => ({
    setProtectedAdmission: (admission: (sender: string) => Promise<void>) => {
      admissions.set(name, admission);
    },
  });
  requireProtectedAdmission(accounts, {
    messages: store('private'),
    groupMessages: store('group'),
  });
  const handles = createProtectedHandlePolicy(accounts);
  admissions.set('handle', (accountId) =>
    handles.publish({
      authority: { session: { accountId } },
    } as SocialContext),
  );
  assert.equal(admissions.size, 3);
  return admissions;
}

await test('protection closes every earlier format, whoever is talking', async () => {
  for (const [, admission] of earlierFormats(everyAccount))
    await assert.rejects(admission(other), {
      status: 409,
      message: 'A new version is ready.',
    });
});

await test('a list closes the earlier formats only for its own accounts', async () => {
  const accounts = readMessageProtection(list);
  assert.ok(accounts);
  for (const [, admission] of earlierFormats(accounts)) {
    await assert.rejects(admission(listed), { status: 409 });
    await admission(other);
  }
});

await test('protection stays off by default and refuses an ambiguous setting', () => {
  assert.equal(readMessageProtection({}), null);
  assert.equal(
    readMessageProtection({ HASH_TALK_MESSAGE_PROTECTION: 'off' }),
    null,
  );
  for (const environment of [
    { HASH_TALK_MESSAGE_PROTECTION: '1' },
    { HASH_TALK_MESSAGE_PROTECTION: 'accounts' },
    { HASH_TALK_MESSAGE_PROTECTION_ACCOUNTS: listed },
    { ...list, HASH_TALK_MESSAGE_PROTECTION: 'everyone' },
    { ...list, HASH_TALK_MESSAGE_PROTECTION_ACCOUNTS: `${listed},` },
    { ...list, HASH_TALK_MESSAGE_PROTECTION_ACCOUNTS: `${listed},${listed}` },
  ])
    assert.throws(() => readMessageProtection(environment));
});

await test('only the sessions of a listed account learn that it is protected', async () => {
  const accounts = readMessageProtection(list);
  assert.ok(accounts);
  const flag = async (accountId: string, protectedAccounts = accounts) => {
    const store = {
      session: () => Promise.resolve({ accountId }),
    } as unknown as AuthenticationStore;
    const service = new AccountService({
      store,
      origin: 'https://0xdmme.app',
      protectedAccounts,
    });
    return (await service.session('token')).protectedMessages;
  };
  assert.equal(await flag(listed), true);
  assert.equal(await flag(other), undefined);
});
