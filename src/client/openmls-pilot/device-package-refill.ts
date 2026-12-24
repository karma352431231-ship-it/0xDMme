import { object } from '../../shared/account/index.ts';
import {
  offeredPackageLimit,
  packageHashes,
  retainedPackageLimit,
} from '../../shared/openmls-pilot/device-package-pool.ts';
import type { PilotDeviceBinding } from '../../shared/openmls-pilot/device-binding.ts';
import type { VaultAuthority } from '../vault-authority/index.ts';
import type { OpenMlsBindings, OpenMlsDevice } from './bindings.ts';
import { bindPilotDevice } from './device-binding.ts';
import {
  knownPilotPackages,
  prepareOfferedPackages,
} from './device-package-pool.ts';

interface RefillInput {
  runtime: OpenMlsBindings;
  device: OpenMlsDevice;
  authority: VaultAuthority;
  request: (payload: Record<string, unknown>) => Promise<unknown>;
}

async function syncPool(
  input: RefillInput,
  known: string[],
  bindings: PilotDeviceBinding[],
) {
  const response = object(
    await input.request({
      operation: 'device-package-pool',
      directory: input.authority.directory,
      known,
      bindings,
    }),
  );
  return {
    known: new Set(known),
    active: new Set(packageHashes(response['active'], offeredPackageLimit)),
    consumed: new Set(
      packageHashes(response['consumed'], retainedPackageLimit),
    ),
  };
}

/** Advertise only public packages whose private state already survived a local commit. */
export async function refillDevicePackages(input: RefillInput): Promise<void> {
  const { authority, runtime, device } = input;
  const locator = authority.session;
  const known = await knownPilotPackages(locator);
  const status = await syncPool(input, known, []);
  const packets = await prepareOfferedPackages(
    { runtime, locator, directory: authority.directory },
    status,
  );
  if (!packets.length) return;
  const bindings: PilotDeviceBinding[] = [];
  for (const packet of packets)
    bindings.push(await bindPilotDevice(authority, device, packet));
  await syncPool(input, known, bindings);
}
