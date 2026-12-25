import { encode } from '../../src/shared/account/index.ts';
import type { OpenMlsBindings } from '../../src/client/openmls-pilot/bindings.ts';
import {
  openPilotDevice,
  openPilotKeyPackage,
  preparePilotKeyPackage,
} from '../../src/client/openmls-pilot/device-custody.ts';
import {
  loadThreadCheckpoint,
  persistThreadCheckpoint,
} from '../../src/client/openmls-pilot/thread-checkpoint.ts';
import { memberIdentity } from '../../src/client/openmls-pilot/member-identity.ts';

function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export async function verifyPilotDeviceCustody(runtime: OpenMlsBindings) {
  const alice = {
    accountId: crypto.randomUUID(),
    deviceId: crypto.randomUUID(),
  };
  const bob = { accountId: crypto.randomUUID(), deviceId: crypto.randomUUID() };
  const packageScope = { runtime, locator: bob, directory: 'a'.repeat(64) };
  const published = await preparePilotKeyPackage(packageScope);
  const previous = await openPilotDevice(runtime, bob);
  const key = previous.signing_key();
  previous.free();
  const receiver = await openPilotKeyPackage(packageScope, key);
  expect(receiver, 'The advertised KeyPackage did not survive reopening.');
  expect(
    encode(receiver.signing_key()) === encode(key),
    'The signing identity changed.',
  );
  const sender = await openPilotDevice(runtime, alice);
  try {
    receiver.join(
      sender.start(published, memberIdentity(bob), key),
      memberIdentity(alice),
      sender.signing_key(),
    );
    const expected = 'Synthetic message for the reopened KeyPackage';
    const opened = receiver.receive(
      sender.send(new TextEncoder().encode(expected)),
    );
    expect(
      new TextDecoder().decode(opened) === expected,
      'The reopened KeyPackage did not decrypt the message.',
    );
  } finally {
    sender.free();
    receiver.free();
  }
  await verifyCheckpoint(alice, bob.accountId);
  return {
    persistedKeyPackageOpenedMessage: true,
    staleCheckpointRefused: true,
  };
}

async function verifyCheckpoint(
  alice: { accountId: string; deviceId: string },
  peer: string,
) {
  const scope = { ...alice, peer };
  const snapshot = await loadThreadCheckpoint(scope);
  const stale = await loadThreadCheckpoint(scope);
  snapshot.receivedThrough = '42';
  await persistThreadCheckpoint(scope, snapshot);
  const refused = await persistThreadCheckpoint(scope, stale).then(
    () => false,
    () => true,
  );
  expect(refused, 'A stale writer overwrote the protected checkpoint.');
  expect(
    (await loadThreadCheckpoint(scope)).receivedThrough === '42',
    'The committed checkpoint did not survive reopening.',
  );
}
