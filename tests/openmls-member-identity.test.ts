import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memberIdentity } from '../src/client/openmls-pilot/member-identity.ts';

const installation = '0f8b6a75-2c1d-4e3f-9a8b-7c6d5e4f3a2b';

await test('one installation gets a distinct protected identity in each account', () => {
  const first = memberIdentity({
    accountId: '11111111-1111-4111-8111-111111111111',
    deviceId: installation,
  });
  const second = memberIdentity({
    accountId: '22222222-2222-4222-8222-222222222222',
    deviceId: installation,
  });
  assert.notEqual(first, second);
  // The protected library accepts identities of at most 64 bytes.
  assert.match(first, /^[0-9a-f]{64}$/u);
  assert.equal(
    memberIdentity({
      accountId: '11111111-1111-4111-8111-111111111111',
      deviceId: installation.toUpperCase(),
    }),
    first,
  );
});

await test('a protected identity requires an account and a device ID', () => {
  for (const device of [
    { accountId: '', deviceId: installation },
    { accountId: installation, deviceId: 'synthetic-device' },
    { accountId: `${installation}/`, deviceId: installation },
  ])
    assert.throws(() => memberIdentity(device), /Invalid protected device/u);
});
