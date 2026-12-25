import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { ProtectionSession } from '../src/client/app/protection-session.ts';
import { accountSession } from '../src/shared/account/index.ts';

const answer = {
  accountId: '11111111-1111-4111-8111-111111111111',
  ecosystem: 'evm',
  address: `0x${'1'.repeat(40)}`,
  name: 'Synthetic',
  deviceId: '22222222-2222-4222-8222-222222222222',
  deviceState: 'pending',
  historyAuthorized: false,
  expiresAt: '2027-01-01T00:00:00.000Z',
  csrf: 'a'.repeat(64),
  profileRevision: 0,
};
const ordinary = accountSession(answer);
const listed = accountSession({ ...answer, protectedMessages: true });

function page(
  t: TestContext,
  options: { included?: boolean; active?: boolean; kept?: boolean } = {},
) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const state = {
    blocked: null as string | null,
    remembered: [] as boolean[],
    restarts: 0,
    outdated: false,
  };
  const session = new ProtectionSession({
    included: options.included ?? true,
    active: options.active ?? false,
    remember: (active) => {
      state.remembered.push(active);
      return options.kept ?? true;
    },
    blocked: () => state.blocked,
    restart: () => state.restarts++,
    outdated: (needed) => {
      state.outdated = needed;
    },
  });
  return { state, session, wait: () => t.mock.timers.tick(500) };
}

await test('the session names a protected account and refuses other values', () => {
  assert.equal(ordinary.protectedMessages, undefined);
  assert.equal(listed.protectedMessages, true);
  assert.throws(() => accountSession({ ...answer, protectedMessages: false }));
});

await test('a page with the right formats never restarts', (t) => {
  const { state, session, wait } = page(t);
  session.setSession(ordinary);
  session.setSession(null);
  wait();
  assert.deepEqual([state.restarts, state.remembered], [0, []]);
});

await test('a listed account restarts the page once open work ends', (t) => {
  const { state, session, wait } = page(t);
  state.blocked = 'signing in';
  session.setSession(listed);
  wait();
  wait();
  assert.equal(state.restarts, 0);
  state.blocked = null;
  wait();
  wait();
  assert.deepEqual([state.restarts, state.remembered], [1, [true]]);
});

await test('leaving the list returns to the earlier formats', (t) => {
  const { state, session, wait } = page(t, { active: true });
  session.setSession(ordinary);
  wait();
  assert.deepEqual([state.restarts, state.remembered], [1, [false]]);
});

await test('sign-out or a browser that keeps nothing never restarts', (t) => {
  const signedOut = page(t);
  signedOut.session.setSession(listed);
  signedOut.session.setSession(null);
  signedOut.wait();
  assert.equal(signedOut.state.restarts, 0);
  t.mock.timers.reset();
  const forgetful = page(t, { kept: false });
  forgetful.session.setSession(listed);
  forgetful.wait();
  assert.equal(forgetful.state.restarts, 0);
});

await test('a build without the library asks for an update', (t) => {
  const { state, session, wait } = page(t, { included: false });
  session.setSession(listed);
  wait();
  assert.deepEqual([state.outdated, state.restarts], [true, 0]);
  session.setSession(ordinary);
  assert.equal(state.outdated, false);
});
