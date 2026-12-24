import { base64, encode, object } from '../../shared/account/index.ts';
import { digest, eventHash } from '../../shared/devices/index.ts';
import {
  archiveAccess,
  archiveAccessStatement,
  pilotArchiveKeyBytes,
} from '../../shared/openmls-pilot/archive-access.ts';
import type { ArchiveAccess } from '../../shared/openmls-pilot/archive-access.ts';
import { verifyDeviceProofs } from '../../shared/openmls-pilot/device-binding.ts';
import {
  encodedArchive,
  pilotSignatureBytes,
} from '../../shared/openmls-pilot/index.ts';
import {
  protectedArchiveHash,
  protectedDeliveryHash,
  protectedManifest,
} from '../../shared/openmls-pilot/protected-delivery.ts';
import type { ProtectedPublication } from '../../shared/openmls-pilot/protected-delivery.ts';
import {
  handleLinkGrant,
  handleLinkStatement,
} from '../../shared/openmls-pilot/handle-link-history.ts';
import type {
  HandleLinkGrant,
  HandleLinkRoute,
} from '../../shared/openmls-pilot/handle-link-history.ts';
import { readSocialDirectory } from '../social-directory/index.ts';
import type { VaultAuthority } from '../vault-authority/index.ts';
import { withArchiveSeed } from './archive-key-store.ts';
import { openArchiveForDevice, rewrapLinkedArchive } from './archive.ts';
import type { Bytes, OpenMlsBindings, OpenMlsDevice } from './bindings.ts';
import { senderSigningKey } from './conversation-authority.ts';
import { openPilotDevice } from './device-custody.ts';
import type { SourceTurn, Destination } from './link-history-types.ts';
import { verifyProtectedCopy } from './protected-delivery.ts';
import { storedRecoveryMaterial } from './recovery-material-store.ts';
import { eraseRecoveryMaterial } from './recovery.ts';
import { decodePilotArchive } from './transport.ts';

export interface HandleDestination {
  source: ArchiveAccess;
  target: ArchiveAccess;
  route: HandleLinkRoute;
  linkDirectory: string;
}
interface HandleSource {
  runtime: OpenMlsBindings;
  device: OpenMlsDevice;
  seed: Bytes;
  root: Bytes | null;
  destination: HandleDestination;
}
export async function verifyHandleLinkDestination(
  turn: SourceTurn,
  destination: Destination,
  raw: unknown,
  request: (fields: Record<string, unknown>) => Promise<unknown>,
): Promise<HandleDestination | null> {
  if (raw === null) return null;
  const data = object(raw),
    source = archiveAccess(data['source']),
    target = archiveAccess(data['target']);
  const directory = await readSocialDirectory(
    (_, payload) =>
      request({
        operation: 'protected-link-handle-directory',
        after: payload['after'],
      }),
    null,
  );
  const current = directory.events.at(-1);
  if (
    !current ||
    directory.profile !== data['profile'] ||
    directory.device !== source.body.deviceId ||
    target.body.accountId !== directory.profile ||
    source.body.accountId !== directory.profile ||
    data['linkDirectory'] !== destination.linkDirectory ||
    (await eventHash(current)) !== data['handleDirectory']
  )
    throw new Error('Linked handle destination differs.');
  for (const access of [source, target])
    await verifyDeviceProofs(
      access,
      current,
      turn.runtime.verify_identity_signature,
      await archiveAccessStatement(access.body),
    );
  return {
    source,
    target,
    linkDirectory: destination.linkDirectory,
    route: {
      sourcePrivateDevice: turn.authority.session.deviceId,
      targetPrivateDevice: destination.access.body.deviceId,
      handleDirectory: await eventHash(current),
    },
  };
}
async function prepare(
  source: HandleSource,
  value: unknown,
): Promise<HandleLinkGrant | undefined> {
  const { runtime, device, seed, root, destination } = source;
  const local = destination.source.body,
    target = destination.target.body;
  const raw = object(value),
    manifest = protectedManifest(raw['manifest']),
    scope = manifest.scope;
  const hash = await protectedDeliveryHash(manifest);
  if (
    raw['id'] !== scope.id ||
    raw['hash'] !== hash ||
    ![scope.senderAccount, scope.recipientAccount].includes(local.accountId)
  )
    throw new Error('Linked handle history scope differs.');
  const archive = encodedArchive(raw['archive'], scope);
  if (
    !('version' in archive) ||
    manifest.archiveHash !== (await protectedArchiveHash(archive))
  )
    throw new Error('Linked handle archive differs.');
  const envelope =
    typeof raw['envelope'] === 'string'
      ? base64(raw['envelope'], 2048)
      : undefined;
  const sourceSeed = envelope ? seed : root;
  if (!sourceSeed) return;
  const wrapped = encode(
    await rewrapLinkedArchive({
      runtime,
      record: decodePilotArchive(scope, archive),
      source: local,
      seed: sourceSeed,
      ...(envelope ? { envelope } : {}),
      linked: raw['linked'] === true,
      target,
      targetKey: base64(target.archiveKey, pilotArchiveKeyBytes),
    }),
  );
  const body = {
    accountId: local.accountId,
    sourceDevice: local.deviceId,
    targetDevice: target.deviceId,
    linkDirectory: destination.linkDirectory,
    message: scope.id,
    messageHash: hash,
    keyHash: await digest(target.archiveKey),
    envelopeHash: await digest(wrapped),
  };
  return handleLinkGrant({
    body,
    route: destination.route,
    envelope: wrapped,
    signature: encode(
      device.sign_statement(handleLinkStatement(destination.route, body)),
    ),
  });
}
export async function transferLinkedHandlePage(
  turn: SourceTurn,
  destination: Destination,
  input: {
    after: string;
    request: (fields: Record<string, unknown>) => Promise<unknown>;
  },
): Promise<string | null | undefined> {
  const page = object(
    await input.request({
      operation: 'protected-link-handle-page',
      device: destination.access.body.deviceId,
      after: input.after,
    }),
  );
  if (!Array.isArray(page['items']) || page['items'].length > 16)
    throw new Error('Invalid linked handle page.');
  const dest = await verifyHandleLinkDestination(
    turn,
    destination,
    page['material'],
    input.request,
  );
  if (!dest) return undefined;
  const local = dest.source.body;
  const device = await openPilotDevice(turn.runtime, local);
  const recovered = await storedRecoveryMaterial(local);
  try {
    if (encode(device.signing_key()) !== dest.source.body.signingKey)
      throw new Error('The local handle link source is unavailable.');
    await withArchiveSeed(local, async (seed) => {
      for (const row of page['items'] as unknown[]) {
        turn.signal.throwIfAborted();
        const grant = await prepare(
          {
            runtime: turn.runtime,
            device,
            seed,
            root: recovered?.seed ?? null,
            destination: dest,
          },
          row,
        );
        if (grant) {
          const result = object(
            await input.request({
              operation: 'protected-link-handle-publish',
              grant,
            }),
          );
          if (result['status'] !== 'saved')
            throw new Error('Linked handle grant was not accepted.');
        }
      }
    });
  } finally {
    device.free();
    if (recovered) eraseRecoveryMaterial(recovered);
  }
  const next = page['next'];
  if (next === null) return null;
  if (
    typeof next !== 'string' ||
    !/^\d{1,16}$/u.test(next) ||
    BigInt(next) <= BigInt(input.after)
  )
    throw new Error('Linked handle cursor differs.');
  return next;
}
async function verifyPrivateLink(
  privateAuthority: VaultAuthority,
  grant: HandleLinkGrant,
) {
  const event = privateAuthority.events.find((candidate) =>
    candidate.devices.some(
      ({ id }) => id === privateAuthority.session.deviceId,
    ),
  );
  if (
    !event ||
    event.kind !== 'link' ||
    event.signer !== grant.route.sourcePrivateDevice ||
    grant.route.targetPrivateDevice !== privateAuthority.session.deviceId ||
    (await eventHash(event)) !== grant.body.linkDirectory
  )
    throw new Error('Linked handle private authorization differs.');
}
export async function openLinkedHandle(input: {
  runtime: OpenMlsBindings;
  handle: VaultAuthority;
  privateAuthority: VaultAuthority;
  seed: Bytes;
  senderKey: Bytes;
  copy: Pick<
    ProtectedPublication,
    'manifest' | 'archive' | 'signature' | 'media' | 'body'
  >;
  entry: Record<string, unknown>;
}): Promise<{ text: string; hash: string }> {
  const { runtime, handle, privateAuthority, seed, senderKey, copy, entry } =
    input;
  const grant = handleLinkGrant(entry['handle_link']),
    source = archiveAccess(entry['link_source']),
    local = handle.session;
  const hash = await verifyProtectedCopy({ runtime, senderKey, copy });
  await verifyHandleLinkProof({
    runtime,
    handle,
    privateAuthority,
    seed,
    grant,
    source,
    id: copy.manifest.scope.id,
    hash,
    statement: handleLinkStatement(grant.route, grant.body),
  });
  const text = await openArchiveForDevice({
    reader: runtime,
    device: local,
    seed,
    envelope: base64(grant.envelope, 2048),
    record: decodePilotArchive(copy.manifest.scope, copy.archive),
  });
  return { text, hash };
}

interface HandleLinkProof {
  runtime: OpenMlsBindings;
  handle: VaultAuthority;
  privateAuthority: VaultAuthority;
  seed: Bytes;
  grant: HandleLinkGrant;
  source: ArchiveAccess;
  id: string;
  hash: string;
  statement: Bytes;
}
async function aliasEvent(input: HandleLinkProof) {
  const { handle, grant, source } = input,
    local = handle.session,
    { body, route } = grant;
  const events = await Promise.all(
    handle.events.map(async (event) => ({
      event,
      hash: await eventHash(event),
    })),
  );
  const event = events.find(
    (value) => value.hash === route.handleDirectory,
  )?.event;
  if (
    !event ||
    !event.devices.some(({ id }) => id === local.deviceId) ||
    body.accountId !== local.accountId ||
    body.targetDevice !== local.deviceId ||
    body.sourceDevice !== source.body.deviceId ||
    source.body.accountId !== local.accountId
  )
    throw new Error('Linked handle alias authority differs.');
  return event;
}
export async function verifyHandleLinkProof(
  input: HandleLinkProof,
): Promise<void> {
  const {
    runtime,
    privateAuthority,
    seed,
    grant,
    source,
    id,
    hash,
    statement,
  } = input;
  await verifyPrivateLink(privateAuthority, grant);
  const event = await aliasEvent(input),
    { body } = grant;
  if (
    body.message !== id ||
    body.messageHash !== hash ||
    body.keyHash !== (await digest(encode(runtime.archive_public_key(seed)))) ||
    body.envelopeHash !== (await digest(grant.envelope))
  )
    throw new Error('Linked handle content differs.');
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
    throw new Error('Linked handle grant signature rejected.');
}
