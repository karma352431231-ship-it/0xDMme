import { protectedBodyBlock, protectedBodyKind } from './body.ts';
import type { ProtectedBodyBlock, ProtectedBodyKind } from './body.ts';
import { socialMedia } from '../social-media/index.ts';
import type { SocialMedia } from '../social-media/index.ts';
import { optionalRelation } from '../daily/index.ts';
import type { MessageRelation } from '../daily/index.ts';
import { AccountError, keys, object, uuid } from '../account/index.ts';
import { canonical, digest, fingerprint } from '../devices/index.ts';
import { archiveDeviceId } from './archive-access.ts';
import type { ArchiveDevice } from './archive-access.ts';
import {
  conversationScope,
  encodedArchive,
  encodedBytes,
  pilotSignatureBytes,
} from './index.ts';
import type { ConversationScope, EncodedConversationArchive } from './index.ts';
import {
  conversationDevices,
  liveOpeningReference,
  livePacket,
  liveRoster,
} from './live-delivery.ts';
import type {
  LiveOpeningReference,
  LivePacket,
  LiveRoster,
} from './live-delivery.ts';
import { protectedMediaBlock } from './media.ts';
import type { ProtectedMediaBlock } from './media.ts';

export const protectedDeviceLimit = conversationDevices;

interface GrantReference extends ArchiveDevice {
  keyHash: string;
  envelopeHash: string;
}

export interface ProtectedAudience {
  scope: ConversationScope;
  senderDirectory: string;
  recipientDirectory: string;
}

interface ManifestContent extends ProtectedAudience {
  archiveHash: string;
  grants: GrantReference[];
  mediaHash?: string;
  bodyHash?: string;
  bodyKind?: ProtectedBodyKind;
  socialMedia?: SocialMedia;
  viewOnceHash?: string;
  relation?: MessageRelation;
}

export type ProtectedOpeningManifest = ManifestContent & {
  version: 2;
  roster: LiveRoster;
};
export type ProtectedFollowUpManifest = ManifestContent & {
  version: 3;
  opening: LiveOpeningReference;
  packetHash: string;
};

export type ProtectedManifest =
  | (ManifestContent & { version: 1 })
  | ProtectedOpeningManifest
  | ProtectedFollowUpManifest;

interface ProtectedCopy {
  manifest: ProtectedManifest;
  archive: EncodedConversationArchive;
  signature: string;
  live?: LivePacket;
  media?: ProtectedMediaBlock;
  body?: ProtectedBodyBlock;
}

export interface ProtectedPublication extends ProtectedCopy {
  envelopes: string[];
}

export interface ProtectedDelivery extends ProtectedCopy {
  envelope: string;
}

function grantReference(input: unknown): GrantReference {
  const data = object(input);
  keys(data, ['accountId', 'deviceId', 'keyHash', 'envelopeHash']);
  return {
    accountId: uuid(data['accountId']),
    deviceId: uuid(data['deviceId']),
    keyHash: fingerprint(data['keyHash']),
    envelopeHash: fingerprint(data['envelopeHash']),
  };
}

function manifestVersion(input: unknown): 1 | 2 | 3 {
  if (input === 1 || input === 2 || input === 3) return input;
  throw new AccountError(400, 'Invalid experimental delivery version.');
}

function protectedGrants(input: unknown): GrantReference[] {
  if (
    !Array.isArray(input) ||
    !input.length ||
    input.length > protectedDeviceLimit
  )
    throw new AccountError(400, 'Invalid experimental device grants.');
  const grants = input.map(grantReference);
  if (new Set(grants.map(archiveDeviceId)).size !== grants.length)
    throw new AccountError(400, 'Duplicate experimental device grants.');
  return grants;
}

export function protectedManifest(input: unknown): ProtectedManifest {
  const data = object(input);
  const version = manifestVersion(data['version']);
  checkManifestFields(data, version);
  const content = {
    scope: conversationScope(data['scope']),
    senderDirectory: fingerprint(data['senderDirectory']),
    recipientDirectory: fingerprint(data['recipientDirectory']),
    archiveHash: fingerprint(data['archiveHash']),
    grants: protectedGrants(data['grants']),
    ...optionalRelation(data['relation']),
    ...(Object.hasOwn(data, 'socialMedia')
      ? { socialMedia: socialMedia(data['socialMedia']) }
      : {}),
    ...(Object.hasOwn(data, 'viewOnceHash')
      ? { viewOnceHash: fingerprint(data['viewOnceHash']) }
      : {}),
    ...(Object.hasOwn(data, 'bodyHash')
      ? {
          bodyHash: fingerprint(data['bodyHash']),
          bodyKind: protectedBodyKind(data['bodyKind']),
        }
      : {}),
    ...(Object.hasOwn(data, 'mediaHash')
      ? { mediaHash: fingerprint(data['mediaHash']) }
      : {}),
  };
  switch (version) {
    case 2:
      return { ...content, version, roster: liveRoster(data['roster']) };
    case 3:
      return {
        ...content,
        version,
        opening: liveOpeningReference(data['opening']),
        packetHash: fingerprint(data['packetHash']),
      };
    default:
      return { ...content, version };
  }
}

export function protectedDeliveryMedia(
  manifest: ProtectedManifest,
  input: unknown,
): ProtectedMediaBlock | undefined {
  if (input === undefined && manifest.mediaHash === undefined) return;
  if (input === undefined || manifest.mediaHash === undefined)
    throw new AccountError(400, 'Missing protected attachment binding.');
  const media = protectedMediaBlock(input);
  if (canonical(media.scope) !== canonical(manifest.scope))
    throw new AccountError(400, 'Protected attachment scope mismatch.');
  return media;
}

export function protectedDeliveryBody(
  manifest: ProtectedManifest,
  input: unknown,
): ProtectedBodyBlock | undefined {
  if (input === undefined && manifest.bodyHash === undefined) return;
  if (input === undefined || manifest.bodyHash === undefined)
    throw new AccountError(400, 'Missing protected message body binding.');
  const body = protectedBodyBlock(input);
  if (
    canonical(body.scope) !== canonical(manifest.scope) ||
    body.kind !== manifest.bodyKind
  )
    throw new AccountError(400, 'Protected message body scope differs.');
  return body;
}

function protectedCopy(data: Record<string, unknown>): ProtectedCopy {
  const manifest = protectedManifest(data['manifest']);
  const archive = encodedArchive(data['archive'], manifest.scope);
  if (!('version' in archive))
    throw new AccountError(
      400,
      'Experimental delivery requires a conversation archive.',
    );
  const media = protectedDeliveryMedia(manifest, data['media']);
  const body = protectedDeliveryBody(manifest, data['body']);
  const copy: ProtectedCopy = {
    manifest,
    archive,
    signature: encodedBytes(data['signature'], pilotSignatureBytes, true),
    ...(media ? { media } : {}),
    ...(body ? { body } : {}),
  };
  if (Object.hasOwn(data, 'live')) {
    if (manifest.version === 1)
      throw new AccountError(
        400,
        'Experimental MLS packet requires a live manifest.',
      );
    copy.live = livePacket(data['live'], manifest.version === 2);
  }
  return copy;
}

function copyFields(data: Record<string, unknown>, field: string): void {
  const fields = ['manifest', 'archive', 'signature', field];
  if (Object.hasOwn(data, 'live')) fields.push('live');
  if (Object.hasOwn(data, 'media')) fields.push('media');
  if (Object.hasOwn(data, 'body')) fields.push('body');
  keys(data, fields);
}

export function protectedPublication(input: unknown): ProtectedPublication {
  const data = object(input);
  copyFields(data, 'envelopes');
  const copy = protectedCopy(data);
  if (copy.manifest.version !== 1 && !copy.live)
    throw new AccountError(
      400,
      'Experimental MLS publication is missing its packet.',
    );
  const envelopes: unknown = data['envelopes'];
  if (
    !Array.isArray(envelopes) ||
    envelopes.length !== copy.manifest.grants.length
  )
    throw new AccountError(400, 'Invalid experimental envelope list.');
  return {
    ...copy,
    envelopes: envelopes.map((value) => encodedBytes(value, 2048)),
  };
}

export function protectedDelivery(input: unknown): ProtectedDelivery {
  const data = object(input);
  copyFields(data, 'envelope');
  return {
    ...protectedCopy(data),
    envelope: encodedBytes(data['envelope'], 2048),
  };
}

/** Compare directory heads in account order, including when the peer replies. */
export function matchesLiveAudience(
  opening: ProtectedAudience,
  next: ProtectedAudience,
): boolean {
  const { scope, senderDirectory, recipientDirectory } = opening;
  const sameDirection = scope.senderAccount === next.scope.senderAccount;
  if (scope.suite !== next.scope.suite) return false;
  return sameDirection
    ? scope.recipientAccount === next.scope.recipientAccount &&
        senderDirectory === next.senderDirectory &&
        recipientDirectory === next.recipientDirectory
    : scope.recipientAccount === next.scope.senderAccount &&
        scope.senderAccount === next.scope.recipientAccount &&
        recipientDirectory === next.senderDirectory &&
        senderDirectory === next.recipientDirectory;
}

export function protectedArchiveHash(
  archive: EncodedConversationArchive,
): Promise<string> {
  return digest(canonical(archive));
}

export function expectedLivePacketHash(
  manifest: ProtectedManifest,
): string | undefined {
  switch (manifest.version) {
    case 2:
      return manifest.roster.hash;
    case 3:
      return manifest.packetHash;
    default:
      return undefined;
  }
}

export function protectedDeliveryHash(
  manifest: ProtectedManifest,
): Promise<string> {
  return digest(canonical(manifest));
}

export function protectedDeliveryStatement(
  hash: string,
): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(
    canonical(['0xDMme experimental protected delivery v1', hash]),
  );
}

function checkManifestFields(
  data: Record<string, unknown>,
  version: 1 | 2 | 3,
): void {
  const fields = [
    'version',
    'scope',
    'senderDirectory',
    'recipientDirectory',
    'archiveHash',
    'grants',
  ];
  if (version === 2) fields.push('roster');
  if (version === 3) fields.push('opening', 'packetHash');
  fields.push(...contentFields(data));
  keys(data, fields);
}

function contentFields(data: Record<string, unknown>): string[] {
  const fields: string[] = [];
  if (Object.hasOwn(data, 'mediaHash')) fields.push('mediaHash');
  if (Object.hasOwn(data, 'bodyHash')) {
    if (Object.hasOwn(data, 'mediaHash') || Object.hasOwn(data, 'viewOnceHash'))
      throw new AccountError(400, 'Conflicting protected content.');
    fields.push('bodyHash', 'bodyKind');
  }
  if (Object.hasOwn(data, 'relation')) fields.push('relation');
  if (Object.hasOwn(data, 'socialMedia')) {
    if (!Object.hasOwn(data, 'mediaHash'))
      throw new AccountError(400, 'Protected social media descriptor missing.');
    fields.push('socialMedia');
  }
  if (Object.hasOwn(data, 'viewOnceHash')) {
    if (Object.hasOwn(data, 'mediaHash'))
      throw new AccountError(400, 'Conflicting protected content.');
    fields.push('viewOnceHash');
  }
  return fields;
}
