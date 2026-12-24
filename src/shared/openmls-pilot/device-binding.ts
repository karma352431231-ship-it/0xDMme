import { AccountError, base64, keys, object, uuid } from '../account/index.ts';
import {
  canonical,
  digest,
  eventHash,
  fingerprint,
  verify,
} from '../devices/index.ts';
import type { DirectoryEvent } from '../devices/index.ts';
import {
  encodedBytes,
  pilotPublicKeyBytes,
  pilotSignatureBytes,
} from './index.ts';

export interface PilotDeviceIdentity {
  accountId: string;
  deviceId: string;
  directory: string;
  signingKey: string;
}

interface DeviceBindingBody extends PilotDeviceIdentity {
  keyPackage: string;
}

export interface SignedPilotDevice<Body extends PilotDeviceIdentity> {
  body: Body;
  directoryProof: string;
  keyProof: string;
}

export type PilotDeviceBinding = SignedPilotDevice<DeviceBindingBody>;

type Bytes = Uint8Array<ArrayBuffer>;
export type PilotSignatureVerifier = (
  key: Bytes,
  statement: Bytes,
  signature: Bytes,
) => boolean;

export function pilotDeviceBinding(input: unknown): PilotDeviceBinding {
  const data = object(input);
  keys(data, ['body', 'directoryProof', 'keyProof']);
  const body = object(data['body']);
  keys(body, [
    'accountId',
    'deviceId',
    'directory',
    'signingKey',
    'keyPackage',
  ]);
  return {
    body: {
      accountId: uuid(body['accountId']),
      deviceId: uuid(body['deviceId']),
      directory: fingerprint(body['directory']),
      signingKey: encodedBytes(body['signingKey'], pilotPublicKeyBytes, true),
      keyPackage: encodedBytes(body['keyPackage'], 48 * 1024),
    },
    directoryProof: encodedBytes(data['directoryProof'], 64, true),
    keyProof: encodedBytes(data['keyProof'], pilotSignatureBytes, true),
  };
}

export async function deviceBindingStatement(
  body: DeviceBindingBody,
): Promise<string> {
  return canonical([
    '0xDMme experimental OpenMLS device binding v1',
    await digest(canonical(body)),
  ]);
}

/** The caller supplies a verified directory from its account or peer authority. */
export async function verifyPilotDeviceBinding(
  binding: PilotDeviceBinding,
  directory: DirectoryEvent,
  verifyPilot: PilotSignatureVerifier,
): Promise<void> {
  if (binding.body.directory !== (await eventHash(directory)))
    throw new AccountError(
      409,
      'Experimental device binding directory changed.',
    );
  await verifyDeviceProofs(
    binding,
    directory,
    verifyPilot,
    await deviceBindingStatement(binding.body),
  );
}

export async function verifyDeviceProofs(
  binding: SignedPilotDevice<PilotDeviceIdentity>,
  directory: DirectoryEvent,
  verifyPilot: PilotSignatureVerifier,
  statement: string,
): Promise<void> {
  const { body, directoryProof, keyProof } = binding;
  const device = directory.devices.find(({ id }) => id === body.deviceId);
  if (!device || body.accountId !== directory.accountId)
    throw new AccountError(
      409,
      'Experimental device binding directory changed.',
    );
  await verify(device.signing, directoryProof, statement);
  if (
    !verifyPilot(
      base64(body.signingKey, pilotPublicKeyBytes),
      new TextEncoder().encode(statement),
      base64(keyProof, pilotSignatureBytes),
    )
  )
    throw new AccountError(403, 'Experimental device key proof rejected.');
}
