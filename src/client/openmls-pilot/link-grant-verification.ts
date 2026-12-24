import { base64, encode } from '../../shared/account/index.ts';
import { digest, eventHash } from '../../shared/devices/index.ts';
import type { DirectoryEvent } from '../../shared/devices/index.ts';
import type {
  ArchiveAccess,
  ArchiveDevice,
} from '../../shared/openmls-pilot/archive-access.ts';
import { pilotSignatureBytes } from '../../shared/openmls-pilot/index.ts';
import type { LinkHistoryGrant } from '../../shared/openmls-pilot/link-history.ts';
import type { Bytes, OpenMlsBindings } from './bindings.ts';
import { senderSigningKey } from './conversation-authority.ts';

interface LinkedGrantAuthority {
  runtime: OpenMlsBindings;
  local: ArchiveDevice;
  events: readonly DirectoryEvent[];
  seed: Bytes;
  grant: LinkHistoryGrant;
  source: ArchiveAccess;
  id: string;
  hash: string;
  statement: Bytes;
}
async function verifyTarget(input: LinkedGrantAuthority) {
  const { body } = input.grant;
  const { local, source } = input;
  const event = input.events.find((candidate) =>
    candidate.devices.some(({ id }) => id === local.deviceId),
  );
  if (
    !event ||
    event.kind !== 'link' ||
    event.signer !== body.sourceDevice ||
    (await eventHash(event)) !== body.linkDirectory ||
    body.accountId !== local.accountId ||
    body.targetDevice !== local.deviceId ||
    source.body.deviceId !== body.sourceDevice ||
    source.body.accountId !== local.accountId
  )
    throw new Error('Linked history proof authority differs.');
  return event;
}
export async function verifyLinkedGrant(
  input: LinkedGrantAuthority,
): Promise<void> {
  const { runtime, seed, grant, source, id, hash, statement } = input;
  const event = await verifyTarget(input);
  const { body } = grant;
  if (
    body.message !== id ||
    body.messageHash !== hash ||
    body.keyHash !== (await digest(encode(runtime.archive_public_key(seed)))) ||
    body.envelopeHash !== (await digest(grant.envelope))
  )
    throw new Error('Linked history proof content differs.');
  const key = await senderSigningKey({
    runtime,
    directory: event,
    access: source,
  });
  if (
    !runtime.verify_identity_signature(
      key,
      statement,
      base64(grant.signature, pilotSignatureBytes),
    )
  )
    throw new Error('Linked history proof signature rejected.');
}
