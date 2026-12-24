import { base64, encode, object } from '../../shared/account/index.ts';
import { digest } from '../../shared/devices/index.ts';
import {
  backupGrantContext,
  backupKeyContext,
  protectedBackupAuthority,
} from '../../shared/openmls-pilot/backup.ts';
import type { ProtectedBackupAuthority } from '../../shared/openmls-pilot/backup.ts';
import type {
  BackupIdentity,
  BackupKeyProtection,
} from '../backup-archive/index.ts';
import type { VaultAuthority } from '../vault-authority/index.ts';
import {
  localGet,
  localPut,
  openLocal,
  sealLocal,
} from '../message-storage/index.ts';
import type { LocalCipher } from '../message-storage/index.ts';
import {
  openAuthenticatedBytes,
  sealAuthenticatedBytes,
} from '../vault-crypto/index.ts';
import type { ConversationPort } from './conversation-authority.ts';
import { verifyAccountArchiveKey } from './conversation-authority.ts';
import type { PilotConversations } from './conversations.ts';
import {
  withRecipientGrantSeed,
  wrapRecipientGrants,
} from './recipient-grants.ts';

const materialSlot = 'protected-backup-material';
interface CachedMaterial {
  directory: string;
  sealed: LocalCipher;
}

async function exportMaterial(
  port: ConversationPort,
  authority: VaultAuthority,
  signal: AbortSignal,
) {
  if (authority.offline) {
    const cached = await localGet<CachedMaterial>(
      authority.session.accountId,
      materialSlot,
    );
    if (cached?.directory !== authority.directory)
      throw new Error(
        'Connect once to verify the current messaging authority before exporting a protected backup.',
      );
    return object(
      JSON.parse(await openLocal(authority, cached.sealed)) as unknown,
    );
  }
  const material = object(
    await port.request(
      authority,
      { operation: 'backup-material', directory: authority.directory },
      signal,
    ),
  );
  if (material['accountId'] !== authority.session.accountId)
    throw new Error('Backup authority differs from the active account.');
  return material;
}
async function saveMaterial(
  authority: VaultAuthority,
  material: Record<string, unknown>,
) {
  if (authority.offline) return;
  const sealed = await sealLocal(
    authority,
    crypto.randomUUID(),
    JSON.stringify(material),
  );
  await localPut(
    authority.session.accountId,
    materialSlot,
    { directory: authority.directory, sealed } satisfies CachedMaterial,
    sealed.bytes.length + 512,
  );
}

/** Keeps the independent PQ layer separate from the wallet-vault wrap and the backup frame format. */
export class PilotBackupProtection implements BackupKeyProtection {
  private readonly port: ConversationPort;
  private readonly devices: Pick<PilotConversations, 'activate'>;
  constructor(
    port: ConversationPort,
    devices: Pick<PilotConversations, 'activate'>,
  ) {
    this.port = port;
    this.devices = devices;
  }
  async seal(
    authority: VaultAuthority,
    identity: BackupIdentity,
    bytes: Uint8Array<ArrayBuffer>,
  ) {
    const signal = AbortSignal.timeout(45000);
    if (!authority.offline) await this.devices.activate(authority, signal);
    const runtime = await this.port.runtime();
    const material = await exportMaterial(this.port, authority, signal);
    const directory = authority.events.at(-1);
    if (
      !directory ||
      directory.accountId !== identity.accountId ||
      material['accountId'] !== identity.accountId
    )
      throw new Error('Backup account authority differs.');
    const archiveKey = await verifyAccountArchiveKey({
      runtime,
      proof: material['recovery'],
      history: authority.events,
    });
    const raw = crypto.getRandomValues(new Uint8Array(32));
    try {
      const grants = await wrapRecipientGrants({
        runtime,
        participant: { directory, archiveKey, accesses: material['accesses'] },
        raw,
        context: (recipient) =>
          backupGrantContext(
            { ...identity, directory: authority.directory },
            recipient,
          ),
      });
      const protectedAuthority = protectedBackupAuthority({
        directory: authority.directory,
        grants,
      });
      const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, [
        'encrypt',
      ]);
      const ciphertext = await sealAuthenticatedBytes(
        key,
        bytes,
        backupKeyContext(identity, protectedAuthority),
      );
      await saveMaterial(authority, material);
      return { authority: protectedAuthority, bytes: ciphertext };
    } finally {
      raw.fill(0);
    }
  }
  async open(
    authority: VaultAuthority,
    identity: BackupIdentity,
    protectedAuthority: ProtectedBackupAuthority,
    bytes: Uint8Array<ArrayBuffer>,
  ) {
    if (
      identity.accountId !== authority.session.accountId ||
      protectedAuthority.grants.accountId !== identity.accountId
    )
      throw new Error('Backup belongs to another account.');
    const runtime = await this.port.runtime();
    return withRecipientGrantSeed(
      authority.session,
      protectedAuthority.grants.grants,
      async (deviceId, seed, keyHash) => {
        if (
          (await digest(encode(runtime.archive_public_key(seed)))) !== keyHash
        )
          throw new Error('Backup recipient key differs.');
        const grant = protectedAuthority.grants.grants.find(
          (entry) => entry.deviceId === deviceId && entry.keyHash === keyHash,
        );
        if (!grant)
          throw new Error('The protected backup grant is unavailable.');
        const raw = runtime.open_archive_key(
          seed,
          backupGrantContext(
            { ...identity, directory: protectedAuthority.directory },
            { accountId: identity.accountId, deviceId },
          ),
          base64(grant.envelope, 2048),
        );
        try {
          const key = await crypto.subtle.importKey(
            'raw',
            raw,
            'AES-GCM',
            false,
            ['decrypt'],
          );
          return await openAuthenticatedBytes(
            key,
            bytes,
            backupKeyContext(identity, protectedAuthority),
          );
        } finally {
          raw.fill(0);
        }
      },
    );
  }
}
