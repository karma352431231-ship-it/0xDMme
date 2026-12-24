import type { ArchiveAccess } from '../../shared/openmls-pilot/archive-access.ts';
import type { VaultAuthority } from '../vault-authority/index.ts';
import type { Bytes, OpenMlsBindings, OpenMlsDevice } from './bindings.ts';

/** Verified source custody and the QR-authorized destination for a history transfer. */
export interface SourceTurn {
  authority: VaultAuthority;
  runtime: OpenMlsBindings;
  device: OpenMlsDevice;
  seed: Bytes;
  root: Bytes | null;
  signal: AbortSignal;
}
export interface Destination {
  access: ArchiveAccess;
  linkDirectory: string;
}
