import { encode } from '../../shared/account/index.ts';
import { deviceBindingStatement } from '../../shared/openmls-pilot/device-binding.ts';
import type { PilotDeviceBinding } from '../../shared/openmls-pilot/device-binding.ts';
import type { SigningAuthority } from '../vault-authority/index.ts';
import type { Bytes, OpenMlsDevice } from './bindings.ts';

export async function bindPilotDevice(
  authority: SigningAuthority,
  device: OpenMlsDevice,
  keyPackage: Bytes = device.key_package(),
): Promise<PilotDeviceBinding> {
  const { accountId, deviceId } = authority.session;
  const body = {
    accountId,
    deviceId,
    directory: authority.directory,
    signingKey: encode(device.signing_key()),
    keyPackage: encode(keyPackage),
  };
  const statement = await deviceBindingStatement(body);
  return {
    body,
    directoryProof: await authority.sign(statement),
    keyProof: encode(
      device.sign_statement(new TextEncoder().encode(statement)),
    ),
  };
}
