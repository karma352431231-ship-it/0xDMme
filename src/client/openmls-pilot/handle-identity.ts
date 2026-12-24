import { base64, encode, object } from '../../shared/account/index.ts';
import { digest } from '../../shared/devices/index.ts';
import {
  handleCapsuleContext,
  handleIdentityCapsule,
} from '../../shared/openmls-pilot/handle-identity.ts';
import type { HandleIdentityCapsule } from '../../shared/openmls-pilot/handle-identity.ts';
import { recoveryCodeStatement } from '../../shared/openmls-pilot/recovery-code.ts';
import type { RecoveryCodeProof } from '../../shared/openmls-pilot/recovery-code.ts';
import type { VaultAuthority } from '../vault-authority/index.ts';
import { prepareArchiveKey, withArchiveSeed } from './archive-key-store.ts';
import { runtimeSuite } from './archive-formats.ts';
import type { Bytes, OpenMlsBindings } from './bindings.ts';
import { verifyAccountArchiveKey } from './conversation-authority.ts';
import type { ConversationPort } from './conversation-authority.ts';
import type { PilotConversations } from './conversations.ts';
import { openPilotDevice } from './device-custody.ts';
import { bindPilotArchive } from './protected-delivery.ts';
import {
  createRecoveryMaterial,
  eraseRecoveryMaterial,
  sealRecoveryCapsule,
  withOpenedRecovery,
  withRecoveryIdentity,
} from './recovery.ts';
import {
  rememberRecoveryMaterial,
  storedRecoveryMaterial,
} from './recovery-material-store.ts';

interface HandleAuthority {
  privateAuthority: VaultAuthority;
  handle: VaultAuthority;
  signal: AbortSignal;
}

interface HandleSetup extends HandleAuthority {
  runtime: OpenMlsBindings;
}

async function createOwnerCapsule(
  input: HandleSetup,
  privateKey: Bytes,
): Promise<HandleIdentityCapsule> {
  const { runtime, handle, privateAuthority } = input;
  const material = createRecoveryMaterial(runtime);
  const credential = crypto.getRandomValues(new Uint8Array(32));
  try {
    return await withRecoveryIdentity(runtime, material, async (identity) => {
      const { reference, ciphertext } = await sealRecoveryCapsule({
        accountId: handle.session.accountId,
        credential,
        material,
        identity,
        reader: runtime,
        suite: runtimeSuite(runtime),
      });
      const capsule = { reference, ciphertext: encode(ciphertext) };
      const statement = recoveryCodeStatement({
        directory: handle.directory,
        previous: null,
        capsule,
      });
      const proof: RecoveryCodeProof = {
        directory: handle.directory,
        revision: handle.events.length,
        deviceId: handle.session.deviceId,
        previous: null,
        reference,
        directoryProof: await handle.sign(statement),
        identityProof: encode(
          identity.sign(new TextEncoder().encode(statement)),
        ),
      };
      return {
        proof,
        capsule,
        privateKeyHash: await digest(encode(privateKey)),
        envelope: encode(
          runtime.seal_archive_key(
            privateKey,
            await handleCapsuleContext(
              privateAuthority.session.accountId,
              reference,
            ),
            credential,
          ),
        ),
      };
    });
  } finally {
    credential.fill(0);
    eraseRecoveryMaterial(material);
  }
}

/** Only a device holding the independent private account root may retain the
 * permanent handle recovery material. Ordinary linked devices use aliases. */
async function restoreOwnerCapsule(
  input: HandleSetup,
  record: HandleIdentityCapsule,
) {
  const { runtime, handle, privateAuthority } = input;
  const privateRoot = await storedRecoveryMaterial(privateAuthority.session);
  if (!privateRoot) return;
  try {
    if (
      (await digest(encode(runtime.archive_public_key(privateRoot.seed)))) !==
      record.privateKeyHash
    )
      throw new Error(
        'Handle recovery belongs to another private messaging root.',
      );
    const credential = runtime.open_archive_key(
      privateRoot.seed,
      await handleCapsuleContext(
        privateAuthority.session.accountId,
        record.proof.reference,
      ),
      base64(record.envelope, 2048),
    );
    try {
      await withOpenedRecovery(
        {
          runtime,
          credential,
          capsule: {
            reference: record.capsule.reference,
            ciphertext: base64(record.capsule.ciphertext, 8192),
          },
        },
        (material) => rememberRecoveryMaterial(handle.session, material),
      );
    } finally {
      credential.fill(0);
    }
  } finally {
    eraseRecoveryMaterial(privateRoot);
  }
}

/** Owns the pseudonymous root capsule and distinct device key bindings. The
 * peer receives only the handle directory and its own PQ public authority. */
export class PilotHandleIdentity {
  private readonly port: ConversationPort;
  private readonly privateDevices: Pick<PilotConversations, 'activate'>;
  constructor(
    port: ConversationPort,
    privateDevices: Pick<PilotConversations, 'activate'>,
  ) {
    this.port = port;
    this.privateDevices = privateDevices;
  }
  private request(input: HandleAuthority, fields: Record<string, unknown>) {
    return this.port.request(
      input.privateAuthority,
      { directory: input.privateAuthority.directory, ...fields },
      input.signal,
    );
  }
  private async owner(input: HandleSetup): Promise<HandleIdentityCapsule> {
    const held = await this.request(input, {
      operation: 'handle-protected-identity',
    });
    if (held !== null) return handleIdentityCapsule(held);
    const material = object(
      await this.request(input, { operation: 'backup-material' }),
    );
    if (material['accountId'] !== input.privateAuthority.session.accountId)
      throw new Error('Private messaging authority differs.');
    const key = await verifyAccountArchiveKey({
      runtime: input.runtime,
      proof: material['recovery'],
      history: input.privateAuthority.events,
    });
    const candidate = await createOwnerCapsule(input, key);
    return handleIdentityCapsule(
      await this.request(input, {
        operation: 'handle-protected-identity-save',
        record: candidate,
      }),
    );
  }
  async activate(input: HandleAuthority): Promise<RecoveryCodeProof> {
    await this.privateDevices.activate(input.privateAuthority, input.signal);
    const runtime = await this.port.runtime();
    const setup = { ...input, runtime };
    const record = await this.owner(setup);
    await verifyAccountArchiveKey({
      runtime,
      proof: record.proof,
      history: input.handle.events,
    });
    await restoreOwnerCapsule(setup, record);
    const local = input.handle.session;
    await prepareArchiveKey(local);
    const device = await openPilotDevice(runtime, local);
    try {
      const access = await withArchiveSeed(local, (seed) =>
        bindPilotArchive({ runtime, authority: input.handle, device, seed }),
      );
      const response = object(
        await this.request(input, {
          operation: 'handle-protected-bind',
          access,
        }),
      );
      if (response['status'] !== 'bound')
        throw new Error('Handle device binding was not accepted.');
    } finally {
      device.free();
    }
    return record.proof;
  }
}
