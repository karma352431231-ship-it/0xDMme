import type { VaultAuthority } from '../vault-authority/index.ts';
import type { ProtectedBackupAuthority } from '../../shared/openmls-pilot/backup.ts';

export interface BackupIdentity {
  id: string;
  accountId: string;
  epoch: number;
}

/** Adds the independent account/device protection outside the existing wallet-vault key wrap. */
export interface BackupKeyProtection {
  seal(
    authority: VaultAuthority,
    identity: BackupIdentity,
    bytes: Uint8Array<ArrayBuffer>,
  ): Promise<{
    authority: ProtectedBackupAuthority;
    bytes: Uint8Array<ArrayBuffer>;
  }>;
  open(
    authority: VaultAuthority,
    identity: BackupIdentity,
    protectedAuthority: ProtectedBackupAuthority,
    bytes: Uint8Array<ArrayBuffer>,
  ): Promise<Uint8Array<ArrayBuffer>>;
}
