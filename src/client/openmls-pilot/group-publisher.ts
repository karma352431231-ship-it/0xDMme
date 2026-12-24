import { eventHash } from '../../shared/devices/index.ts';
import type { DirectoryEvent } from '../../shared/devices/index.ts';
import { archiveAccess } from '../../shared/openmls-pilot/archive-access.ts';
import type { ArchiveDevice } from '../../shared/openmls-pilot/archive-access.ts';
import type { OpenMlsBindings } from './bindings.ts';
import { senderSigningKey } from './conversation-authority.ts';

/** The enclosing signed group object determines which historical device to authenticate. */
export async function verifyGroupPublisher(input: {
  runtime: OpenMlsBindings;
  device: ArchiveDevice;
  access: unknown;
  history: readonly DirectoryEvent[];
}) {
  const { runtime, device, history } = input;
  const access = archiveAccess(input.access);
  const { accountId, deviceId, directory } = access.body;
  if (accountId !== device.accountId || deviceId !== device.deviceId)
    throw new Error('Protected group publisher identity differs.');
  for (const event of history) {
    if (event.accountId !== accountId || (await eventHash(event)) !== directory)
      continue;
    return senderSigningKey({ runtime, directory: event, access });
  }
  throw new Error('Protected group publisher directory is unavailable.');
}
