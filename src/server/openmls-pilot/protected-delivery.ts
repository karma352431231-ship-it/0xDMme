import { protectedBodyHash } from '../../shared/openmls-pilot/body.ts';
import {
  AccountError,
  base64,
  boundedText,
  keys,
  requireWalletSession,
  uuid,
} from '../../shared/account/index.ts';
import type { AccountSession } from '../../shared/account/index.ts';
import { digest, fingerprint } from '../../shared/devices/index.ts';
import { archiveAccess } from '../../shared/openmls-pilot/archive-access.ts';
import type { ArchiveAccess } from '../../shared/openmls-pilot/archive-access.ts';
import type { PilotSignatureVerifier } from '../../shared/openmls-pilot/device-binding.ts';
import { livePacketHash } from '../../shared/openmls-pilot/live-delivery.ts';
import { protectedMediaHash } from '../../shared/openmls-pilot/media.ts';
import {
  pilotPublicKeyBytes,
  pilotSignatureBytes,
} from '../../shared/openmls-pilot/index.ts';
import {
  expectedLivePacketHash,
  protectedArchiveHash,
  protectedDeliveryHash,
  protectedDeliveryStatement,
  protectedPublication,
} from '../../shared/openmls-pilot/protected-delivery.ts';
import type { ProtectedPublication } from '../../shared/openmls-pilot/protected-delivery.ts';
import type { PilotProtectedDeliveryStore } from './protected-delivery-store.ts';
import type { PilotStore } from './store.ts';
import type { createProtectedMediaReader } from './media-delivery.ts';
import type { createProtectedRemoval } from './removal.ts';

interface ProtectedDependencies {
  delivery: PilotProtectedDeliveryStore;
  store: Pick<PilotStore, 'deviceKey'>;
  verify: PilotSignatureVerifier;
  readMedia?: ReturnType<typeof createProtectedMediaReader>;
  remove: ReturnType<typeof createProtectedRemoval>;
  register: (
    session: AccountSession,
    access: ArchiveAccess,
  ) => Promise<{ status: string }>;
}

export function createProtectedDeliveryOperations(
  dependencies: ProtectedDependencies,
) {
  const { delivery, register } = dependencies;
  const operateDelivery = async (
    session: AccountSession,
    data: Record<string, unknown>,
  ): Promise<unknown> => {
    switch (data['operation']) {
      case 'bind-archive':
        keys(data, ['operation', 'access']);
        return register(session, archiveAccess(data['access']));
      case 'backup-material':
        keys(data, ['operation', 'directory']);
        return delivery.backupMaterial({
          session,
          directory: fingerprint(data['directory']),
        });
      case 'archive-material':
        keys(data, ['operation', 'directory', 'peer']);
        return delivery.material(
          { session, directory: fingerprint(data['directory']) },
          uuid(data['peer']),
        );
      case 'publish-protected':
        keys(data, ['operation', 'publication']);
        return publishProtected(
          dependencies,
          session,
          protectedPublication(data['publication']),
        );
      case 'acknowledge-protected':
        keys(data, ['operation', 'id', 'directory', 'hash']);
        await delivery.acknowledge(
          { session, directory: fingerprint(data['directory']) },
          uuid(data['id']),
          fingerprint(data['hash']),
        );
        return { status: 'received' };
      case 'protected-history':
        requireWalletSession(session);
        keys(data, ['operation', 'id']);
        return delivery.history(session.accountId, uuid(data['id']));
      default:
        throw new AccountError(404, 'Experimental operation is unavailable.');
    }
  };
  return (session: AccountSession, data: Record<string, unknown>) =>
    routeProtectedMedia(dependencies, session, data) ??
    readProtectedOperation(delivery, session, data) ??
    operateDelivery(session, data);
}

function readProtectedOperation(
  delivery: ProtectedDependencies['delivery'],
  session: AccountSession,
  data: Record<string, unknown>,
) {
  switch (data['operation']) {
    case 'protected-delivery':
      keys(data, ['operation', 'id', 'directory']);
      return delivery.delivery(
        { session, directory: fingerprint(data['directory']) },
        uuid(data['id']),
      );
    case 'protected-inbox':
      keys(data, ['operation', 'directory', 'after']);
      return delivery.inbox(
        { session, directory: fingerprint(data['directory']) },
        inboxCursor(data['after']),
      );
    case 'protected-backup-page':
      keys(data, ['operation', 'directory', 'after']);
      return delivery.backupPage(
        { session, directory: fingerprint(data['directory']) },
        inboxCursor(data['after']),
      );
    case 'protected-thread':
      return readThread(delivery, session, data);
    case 'protected-latest':
      keys(data, ['operation', 'directory', 'peers']);
      return delivery.latest(
        { session, directory: fingerprint(data['directory']) },
        listedPeers(data['peers']),
      );
    case 'protected-kept':
      keys(data, ['operation', 'directory', 'rows']);
      return delivery.present(
        { session, directory: fingerprint(data['directory']) },
        keptRows(data['rows']),
      );
    case 'protected-receipt':
      keys(data, ['operation', 'directory', 'peer', 'id']);
      return delivery.receipt(
        { session, directory: fingerprint(data['directory']) },
        uuid(data['peer']),
        uuid(data['id']),
      );
  }
}
function readThread(
  delivery: ProtectedDependencies['delivery'],
  session: AccountSession,
  data: Record<string, unknown>,
) {
  keys(data, [
    'operation',
    'directory',
    'peer',
    'before',
    ...(Object.hasOwn(data, 'message') ? ['message'] : []),
    ...(Object.hasOwn(data, 'profileOnly') ? ['profileOnly'] : []),
    ...(Object.hasOwn(data, 'latest') ? ['latest'] : []),
    ...(Object.hasOwn(data, 'known') ? ['known'] : []),
  ]);
  return delivery.thread(
    { session, directory: fingerprint(data['directory']) },
    uuid(data['peer']),
    optionalCursor(data['before']),
    {
      ...(data['message'] === undefined
        ? {}
        : { message: uuid(data['message']) }),
      ...(data['profileOnly'] === true ? { profileOnly: true } : {}),
      ...(data['latest'] === true ? { latest: true } : {}),
      ...(data['known'] === undefined
        ? {}
        : { known: knownRows(data['known']) }),
    },
  );
}
function routeProtectedMedia(
  dependencies: ProtectedDependencies,
  session: AccountSession,
  data: Record<string, unknown>,
) {
  switch (data['operation']) {
    case 'delete-protected':
      return dependencies.remove(session, data);
    case 'protected-media-part':
    case 'protected-media-confirm':
      return dependencies.readMedia?.(session, data);
    default:
      return undefined;
  }
}

/** Rows one device kept from the latest page: at most a page with its edits. */
function knownRows(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length || value.length > 16 * 6)
    throw new AccountError(400, 'Invalid protected page rows.');
  return [...new Set(value.map(uuid))];
}

/** Rows kept from the latest pages of a few conversations, checked at once. */
function keptRows(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length || value.length > 8 * 16 * 6)
    throw new AccountError(400, 'Invalid protected page rows.');
  return [...new Set(value.map(uuid))];
}

function listedPeers(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length || value.length > 16)
    throw new AccountError(400, 'Invalid direct conversation.');
  return [...new Set(value.map(uuid))];
}

function optionalCursor(value: unknown): string | null {
  return value === null ? null : inboxCursor(value);
}

function inboxCursor(input: unknown): string {
  const value = boundedText(input, 19);
  if (
    !/^(0|[1-9][0-9]{0,18})$/u.test(value) ||
    BigInt(value) > 9_223_372_036_854_775_807n
  )
    throw new AccountError(400, 'Invalid experimental inbox cursor.');
  return value;
}

async function publishProtected(
  { delivery, store, verify }: ProtectedDependencies,
  session: AccountSession,
  publication: ProtectedPublication,
): Promise<{ hash: string }> {
  const { manifest, signature } = publication;
  const { scope } = manifest;
  if (
    scope.senderAccount !== session.accountId ||
    scope.senderDevice !== session.deviceId
  )
    throw new AccountError(403, 'Experimental sender scope mismatch.');
  const hash = await protectedDeliveryHash(manifest);
  const senderKey = await store.deviceKey(session);
  if (
    !verify(
      base64(senderKey, pilotPublicKeyBytes),
      protectedDeliveryStatement(hash),
      base64(signature, pilotSignatureBytes),
    )
  )
    throw new AccountError(403, 'Experimental delivery signature rejected.');
  await verifyProtectedPayload(publication);
  await delivery.publish({
    authority: { session, directory: manifest.senderDirectory },
    publication,
    hash,
  });
  return { hash };
}

export async function verifyProtectedPayload({
  manifest,
  archive,
  envelopes,
  live,
  media,
  body,
}: ProtectedPublication) {
  const envelopeHashes = await Promise.all(envelopes.map(digest));
  if (
    manifest.archiveHash !== (await protectedArchiveHash(archive)) ||
    manifest.bodyHash !== (body ? await protectedBodyHash(body) : undefined) ||
    manifest.grants.some(
      ({ envelopeHash }, index) => envelopeHash !== envelopeHashes[index],
    ) ||
    (media && manifest.mediaHash !== (await protectedMediaHash(media)))
  )
    throw new AccountError(
      400,
      'Experimental protected delivery payload differs from its signature.',
    );
  if (live && expectedLivePacketHash(manifest) !== (await livePacketHash(live)))
    throw new AccountError(
      400,
      'Experimental MLS packet differs from its signature.',
    );
}
