import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  localIdentity,
  nameIdentity,
  storedIdentity,
} from '../src/client/device-storage/index.ts';
import { deviceDatabase } from './fixtures/device-database.ts';

await test('tested device keys are not tested again while their record is unchanged', async (t) => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  const install = () => {
    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      value: deviceDatabase(),
    });
  };
  install();
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'indexedDB', original);
    else Reflect.deleteProperty(globalThis, 'indexedDB');
  });
  const account = crypto.randomUUID(),
    device = crypto.randomUUID();
  const opened = t.mock.method(crypto.subtle, 'decrypt');
  const tests = () => {
    const count = opened.mock.callCount();
    opened.mock.resetCalls();
    return count;
  };

  await localIdentity(account, device, 'Phone');
  const tested = await localIdentity(account, device, 'Phone');
  assert.ok(tests() > 0, 'The first read tests the stored keys');
  assert.equal(await localIdentity(account, device, 'Phone', tested), tested);
  assert.equal(await storedIdentity(account, device, tested), tested);
  assert.equal(tests(), 0);

  await nameIdentity(account, tested, 'Renamed phone');
  const renamed = await localIdentity(account, device, 'Phone', tested);
  assert.equal(renamed.public.name, 'Renamed phone');
  assert.ok(tests() > 0, 'A changed record is tested');

  install();
  await assert.rejects(
    storedIdentity(account, device, tested),
    /no local key/u,
    'Keys in memory never stand in for a removed identity',
  );
});
