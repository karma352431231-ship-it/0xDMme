import { keys, object, uuid } from '../account/index.ts';
import { canonical, digest, fingerprint } from '../devices/index.ts';
import type {
  PilotDeviceIdentity,
  SignedPilotDevice,
} from './device-binding.ts';
import {
  encodedBytes,
  pilotPublicKeyBytes,
  pilotSignatureBytes,
} from './index.ts';

export const pilotArchiveKeyBytes = 1216;

export interface ArchiveDevice {
  accountId: string;
  deviceId: string;
}

export interface ArchiveAccessBody extends PilotDeviceIdentity {
  archiveKey: string;
}

export type ArchiveAccess = SignedPilotDevice<ArchiveAccessBody>;

export function archiveAccess(input: unknown): ArchiveAccess {
  const data = object(input);
  keys(data, ['body', 'directoryProof', 'keyProof']);
  const body = object(data['body']);
  keys(body, [
    'accountId',
    'deviceId',
    'directory',
    'signingKey',
    'archiveKey',
  ]);
  return {
    body: {
      accountId: uuid(body['accountId']),
      deviceId: uuid(body['deviceId']),
      directory: fingerprint(body['directory']),
      signingKey: encodedBytes(body['signingKey'], pilotPublicKeyBytes, true),
      archiveKey: encodedBytes(body['archiveKey'], pilotArchiveKeyBytes, true),
    },
    directoryProof: encodedBytes(data['directoryProof'], 64, true),
    keyProof: encodedBytes(data['keyProof'], pilotSignatureBytes, true),
  };
}

export async function archiveAccessStatement(
  body: ArchiveAccessBody,
): Promise<string> {
  return canonical([
    '0xDMme experimental archive access v1',
    await digest(canonical(body)),
  ]);
}

export function archiveDeviceId({
  accountId,
  deviceId,
}: ArchiveDevice): string {
  return `${accountId}/${deviceId}`;
}
