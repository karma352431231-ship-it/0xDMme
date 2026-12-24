import { archiveDirectText } from '../../src/client/openmls-pilot/archive.ts';
import { verifyRecoveryCodeUi } from './openmls-recovery-code-browser.ts';
import { verifyPilotDeviceCustody } from './openmls-device-custody-browser.ts';
import { verifyGroupSessionPersistence } from './openmls-group-session-browser.ts';
import {
  verifyGroupSynchronization,
  verifyGroupPublication,
} from './openmls-group-sync-browser.ts';
import { verifyInstalledConversationParts } from './openmls-conversation-browser.ts';
import { verifyProtectedMedia } from './openmls-media-browser.ts';
import {
  runtimeSuite,
  withLegacyArchive,
} from '../../src/client/openmls-pilot/archive-formats.ts';
import {
  prepareArchiveKey,
  withArchiveSeed,
} from '../../src/client/openmls-pilot/archive-key-store.ts';
import type {
  OpenMlsBindings,
  OpenMlsDevice,
} from '../../src/client/openmls-pilot/bindings.ts';
import {
  decryptFirstText,
  directScope,
  encryptFirstText,
} from '../../src/client/openmls-pilot/direct.ts';
import type { Participant } from '../../src/client/openmls-pilot/direct.ts';
import {
  makeRecoveryCapsule,
  recoverDirectHistory,
  recoveryStatement,
} from '../../src/client/openmls-pilot/recovery.ts';
import type {
  CapsuleReference,
  RecoveryAuthority,
} from '../../src/client/openmls-pilot/recovery.ts';
import { base64, encode } from '../../src/shared/account/index.ts';
import { canonical, digest } from '../../src/shared/devices/index.ts';

const text = 'A synthetic direct message from the 0xDMme OpenMLS pilot.';

function expect(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function refused(work: () => unknown, reason: RegExp): Promise<void> {
  try {
    await work();
  } catch (error) {
    if (error instanceof Error && reason.test(error.message)) return;
    throw error;
  }
  throw new Error('The experimental operation unexpectedly succeeded');
}

function participant(accountId: string, runtime: OpenMlsBindings) {
  const deviceId = crypto.randomUUID();
  const device = new runtime.DirectDevice(deviceId);
  return {
    device,
    public: { accountId, deviceId, signingKey: device.signing_key() },
  };
}

function recoveryAuthority(
  runtime: OpenMlsBindings,
  reference: CapsuleReference,
  candidate: Participant,
) {
  let walletConfirmed = false;
  let enrolled = false;
  const challenge = crypto.randomUUID();
  const expected = {
    accountId: candidate.accountId,
    capsuleId: reference.id,
    challenge,
    deviceId: candidate.deviceId,
    deviceKey: encode(candidate.signingKey),
  };
  const authority: RecoveryAuthority = {
    current(accountId, deviceId) {
      if (
        !walletConfirmed ||
        accountId !== expected.accountId ||
        deviceId !== expected.deviceId
      ) {
        return Promise.reject(
          new Error('Experimental wallet-confirmed session required'),
        );
      }
      return Promise.resolve({ reference, challenge });
    },
    enroll(body, proof) {
      const statement = recoveryStatement(body);
      if (
        !walletConfirmed ||
        enrolled ||
        canonical(body) !== canonical(expected) ||
        !runtime.verify_identity_signature(
          base64(reference.identityKey, 1312),
          statement,
          proof.identity,
        ) ||
        !runtime.verify_identity_signature(
          candidate.signingKey,
          statement,
          proof.device,
        )
      ) {
        return Promise.reject(
          new Error('Experimental recovery enrollment refused'),
        );
      }
      enrolled = true;
      return Promise.resolve();
    },
  };
  return {
    authority,
    confirmTestWallet() {
      walletConfirmed = true;
    },
    wasEnrolled() {
      return enrolled;
    },
  };
}

async function deliver(input: {
  runtime: OpenMlsBindings;
  alice: ReturnType<typeof participant>;
  bob: ReturnType<typeof participant>;
  reference: CapsuleReference;
}) {
  const { runtime, alice, bob, reference } = input;
  const scope = directScope(
    crypto.randomUUID(),
    alice.public,
    bob.public,
    runtimeSuite(runtime),
  );
  const keyPackage = bob.device.key_package();
  const send = {
    device: alice.device,
    scope,
    recipient: bob.public,
    keyPackage,
    text,
  };
  const other = participant(bob.public.accountId, runtime);
  try {
    await refused(
      () =>
        encryptFirstText({ ...send, keyPackage: other.device.key_package() }),
      /peer differs/u,
    );
  } finally {
    other.device.free();
  }

  const delivery = structuredClone(encryptFirstText(send));
  const receive = {
    device: bob.device,
    delivery,
    sender: alice.public,
    recipient: bob.public,
  };
  const alteredScope = {
    ...delivery.scope,
    recipientAccount: alice.public.accountId,
  };
  await refused(
    () =>
      decryptFirstText({
        ...receive,
        delivery: { ...delivery, scope: alteredScope },
      }),
    /scope mismatch/u,
  );
  expect(
    decryptFirstText(receive) === text,
    'Recipient received different text',
  );
  await refused(
    () => bob.device.receive(delivery.message),
    /authentication or replay/u,
  );
  const archive = await archiveDirectText({
    runtime,
    sender: alice.device,
    recipientKey: base64(reference.archiveKey, 2048),
    scope,
    text,
  });
  return {
    scope,
    archive: structuredClone(archive),
    messageBytes: delivery.message.length,
  };
}

async function restore(input: {
  runtime: OpenMlsBindings;
  candidate: ReturnType<typeof participant>;
  capsule: Awaited<ReturnType<typeof makeRecoveryCapsule>>;
  credential: Uint8Array<ArrayBuffer>;
  published: Awaited<ReturnType<typeof deliver>>;
  sender: Participant;
}): Promise<void> {
  const { runtime, candidate, capsule, credential, published, sender } = input;
  const state = recoveryAuthority(runtime, capsule.reference, candidate.public);
  const attempt = {
    runtime,
    candidate: candidate.public,
    candidateDevice: candidate.device,
    capsule,
    credential,
    authority: state.authority,
    archive: published.archive,
    scope: published.scope,
    senderKey: sender.signingKey,
  };
  await refused(
    () => recoverDirectHistory(attempt),
    /wallet-confirmed session required/u,
  );
  state.confirmTestWallet();
  await refused(
    () => recoverDirectHistory({ ...attempt, credential: null }),
    /Independent recovery credential/u,
  );
  const stale = {
    ...capsule,
    reference: { ...capsule.reference, id: crypto.randomUUID() },
  };
  await refused(
    () => recoverDirectHistory({ ...attempt, capsule: stale }),
    /current recovery capsule mismatch/u,
  );
  const altered = {
    ...published.archive,
    ciphertext: published.archive.ciphertext.slice(),
  };
  altered.ciphertext[0] = (altered.ciphertext[0] ?? 0) ^ 1;
  await refused(
    () => recoverDirectHistory({ ...attempt, archive: altered }),
    /archive signature rejected/u,
  );
  const other = participant(candidate.public.accountId, runtime);
  try {
    await refused(
      () => recoverDirectHistory({ ...attempt, candidateDevice: other.device }),
      /enrollment refused/u,
    );
  } finally {
    other.device.free();
  }
  expect(!state.wasEnrolled(), 'An invalid restore enrolled a device');
  expect(
    (await recoverDirectHistory(attempt)) === text,
    'New device recovered different text',
  );
  expect(
    state.wasEnrolled(),
    'The existing identity did not enroll the new device',
  );
}

async function run(runtime: OpenMlsBindings, reader = runtime) {
  const credential = crypto.getRandomValues(new Uint8Array(32));
  const alice = participant(crypto.randomUUID(), runtime);
  const bob = participant(crypto.randomUUID(), runtime);
  let originalDevice: OpenMlsDevice | undefined = bob.device;
  try {
    const capsule = await makeRecoveryCapsule({
      runtime,
      accountId: bob.public.accountId,
      credential,
    });
    const published = await deliver({
      runtime,
      alice,
      bob,
      reference: capsule.reference,
    });
    originalDevice.free();
    originalDevice = undefined;
    const replacement = participant(bob.public.accountId, reader);
    try {
      await restore({
        runtime: reader,
        candidate: replacement,
        capsule,
        credential,
        published,
        sender: alice.public,
      });
      return {
        firstDirectTextDelivered: true,
        archivedSuite: runtimeSuite(runtime),
        activeSuite: runtimeSuite(reader),
        messageBytes: published.messageBytes,
        newDeviceRecoveredSameText: true,
        existingIdentityAuthorizedNewDevice: true,
        substitutedPeerAndReplayRefused: true,
        mismatchedAccountAndCapsuleRefused: true,
        missingWalletOrCredentialRefused: true,
        alteredArchiveRefused: true,
      };
    } finally {
      replacement.device.free();
    }
  } finally {
    credential.fill(0);
    originalDevice?.free();
    alice.device.free();
  }
}

async function archiveKeyProbe(runtime: OpenMlsBindings, step: string) {
  const device = {
    accountId: '9ae9992a-3034-4ca0-8715-e2ff05053706',
    deviceId: '74677745-11e6-4e20-817a-408cf37fb205',
  };
  if (step === 'stage')
    await Promise.all([prepareArchiveKey(device), prepareArchiveKey(device)]);
  else if (step !== 'reopen')
    throw new Error('Unknown archive key probe step.');
  await refused(
    () =>
      withArchiveSeed(
        {
          ...device,
          deviceId: '8eaac6d0-1f15-4928-84c4-b3ad4599c5f2',
        },
        () => {
          throw new Error('Unexpected archive key');
        },
      ),
    /archive key is unavailable/u,
  );
  const keyHash = await withArchiveSeed(device, (seed) =>
    digest(encode(runtime.archive_public_key(seed))),
  );
  return { step, keyHash, unrelatedDeviceRefused: true };
}

async function loadRuntime(name: string): Promise<OpenMlsBindings> {
  const moduleUrl = new URL(name, document.baseURI);
  const runtime = (await import(moduleUrl.href)) as OpenMlsBindings & {
    default(): Promise<unknown>;
  };
  await runtime.default();
  return runtime;
}

const output = document.querySelector('output');
expect(output !== null, 'Experimental output missing');
try {
  const runtime = withLegacyArchive(await loadRuntime('openmls-pilot.js'), () =>
    loadRuntime('openmls-legacy.js'),
  );
  const parameters = new URL(location.href).searchParams;
  const keyStep = parameters.get('archive-key');
  const upgrade = parameters.has('archive-upgrade');
  output.textContent = JSON.stringify(
    parameters.has('media-attachment')
      ? await verifyProtectedMedia(runtime)
      : parameters.has('group-session')
        ? {
            ...(await verifyGroupSessionPersistence(runtime)),
            ...(await verifyGroupSynchronization(runtime)),
            ...(await verifyGroupPublication(runtime)),
          }
        : parameters.has('recovery-code-ui')
          ? await verifyRecoveryCodeUi(runtime)
          : parameters.has('device-custody')
            ? await verifyPilotDeviceCustody(runtime)
            : parameters.has('conversation-client')
              ? await verifyInstalledConversationParts(runtime)
              : keyStep === null
                ? await run(
                    upgrade ? await loadRuntime('openmls-legacy.js') : runtime,
                    runtime,
                  )
                : await archiveKeyProbe(runtime, keyStep),
  );
  output.dataset.status = 'passed';
} catch (error) {
  output.textContent =
    error instanceof Error ? error.message : 'Experimental OpenMLS run failed';
  output.dataset.status = 'failed';
}

const webKit = window as Window & {
  webkit?: {
    messageHandlers?: {
      pqLab?: { postMessage(result: { status: string; result: string }): void };
    };
  };
};
webKit.webkit?.messageHandlers?.pqLab?.postMessage({
  status: output.dataset.status ?? 'failed',
  result: output.textContent ?? '',
});
