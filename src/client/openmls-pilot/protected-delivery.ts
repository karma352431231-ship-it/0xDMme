import { protectedBodyHash } from '../../shared/openmls-pilot/body.ts';
import { sealProtectedBody } from './body.ts';
import type { SocialMedia } from '../../shared/social-media/index.ts';
import type { MessageRelation } from '../../shared/daily/index.ts';
import { base64, encode } from '../../shared/account/index.ts';
import { canonical, digest, eventHash } from '../../shared/devices/index.ts';
import type { AttachmentContent } from '../../shared/attachments/index.ts';
import {
  archiveAccessStatement,
  archiveDeviceId,
} from '../../shared/openmls-pilot/archive-access.ts';
import type {
  ArchiveAccess,
  ArchiveDevice,
} from '../../shared/openmls-pilot/archive-access.ts';
import { pilotSignatureBytes } from '../../shared/openmls-pilot/index.ts';
import type {
  ArchiveEnvelopes,
  ConversationScope,
} from '../../shared/openmls-pilot/index.ts';
import {
  protectedArchiveHash,
  protectedDelivery,
  protectedDeliveryHash,
  protectedDeliveryStatement,
} from '../../shared/openmls-pilot/protected-delivery.ts';
import { protectedMediaHash } from '../../shared/openmls-pilot/media.ts';
import type {
  ProtectedManifest,
  ProtectedOpeningManifest,
  ProtectedPublication,
} from '../../shared/openmls-pilot/protected-delivery.ts';
import type { SigningAuthority } from '../vault-authority/index.ts';
import { archiveTextForDevices, openArchiveForDevice } from './archive.ts';
import { archiveReader, runtimeSuite } from './archive-formats.ts';
import type { Bytes, OpenMlsBindings, OpenMlsDevice } from './bindings.ts';
import type { LivePacket } from '../../shared/openmls-pilot/live-delivery.ts';
import { prepareLiveConversation } from './live-delivery.ts';
import type { LiveConversationSession } from './live-delivery.ts';
import { decodePilotArchive, encodePilotArchive } from './transport.ts';
import { sealProtectedMedia } from './media.ts';
import { verifiedArchiveAccesses } from './archive-authority.ts';
import type { ArchiveParticipant } from './archive-authority.ts';

export async function bindPilotArchive(input: {
  runtime: OpenMlsBindings;
  authority: SigningAuthority;
  device: OpenMlsDevice;
  seed: Bytes;
}): Promise<ArchiveAccess> {
  const { runtime, authority, device, seed } = input;
  const { accountId, deviceId } = authority.session;
  const body = {
    accountId,
    deviceId,
    directory: authority.directory,
    signingKey: encode(device.signing_key()),
    archiveKey: encode(runtime.archive_public_key(seed)),
  };
  const statement = await archiveAccessStatement(body);
  return {
    body,
    directoryProof: await authority.sign(statement),
    keyProof: encode(
      device.sign_statement(new TextEncoder().encode(statement)),
    ),
  };
}

interface ProtectedSendScope {
  runtime: OpenMlsBindings;
  sender: OpenMlsDevice;
  senderDevice: string;
  id: string;
  participants: ArchiveEnvelopes<ArchiveParticipant>;
  relation?: MessageRelation;
}

export type ProtectedMessageContent =
  | { text: string; attachment?: never; profile?: never; viewOnceHash?: string }
  | { profile: string; text?: never; attachment?: never; viewOnceHash?: never }
  | {
      attachment: AttachmentContent;
      profile?: never;
      socialMedia?: SocialMedia;
      text?: never;
      viewOnceHash?: never;
    };

type ProtectedSend = ProtectedSendScope &
  ProtectedMessageContent &
  (
    | { session: LiveConversationSession; packages?: never }
    | { session?: never; packages?: unknown }
  );

interface PreparedProtectedText {
  publication: ProtectedPublication;
  confirmOpening?: (acceptedHash: string) => LiveConversationSession;
}

async function prepareManifest(
  input: ProtectedSend,
  copy: Omit<ProtectedOpeningManifest, 'version' | 'roster'>,
  text: string,
): Promise<{
  manifest: ProtectedManifest;
  live?: LivePacket;
  pinOpening?: (hash: string) => LiveConversationSession;
}> {
  const { runtime, sender, participants } = input;
  if (input.session) {
    const { live, opening, packetHash } = await input.session.prepare(
      copy,
      text,
    );
    return { manifest: { ...copy, version: 3, opening, packetHash }, live };
  }
  const ready = await prepareLiveConversation({
    runtime,
    sender,
    scope: copy.scope,
    text,
    packages: input.packages,
    directories: {
      sender: participants.sender.directory,
      recipient: participants.recipient.directory,
    },
  });
  if (!ready) return { manifest: { ...copy, version: 1 } };
  const manifest: ProtectedOpeningManifest = {
    ...copy,
    version: 2,
    roster: ready.roster,
  };
  return {
    manifest,
    live: ready.live,
    pinOpening: (hash) => ready.pinOpening({ manifest, hash }),
  };
}

async function contentForMessage(
  input: ProtectedMessageContent,
  scope: ConversationScope,
) {
  if (input.attachment) {
    const { ticket, block } = await sealProtectedMedia(
      scope,
      input.attachment,
      input.socialMedia,
    );
    return { text: ticket, media: block, body: undefined };
  }
  if (input.profile !== undefined) {
    const { ticket, body } = await sealProtectedBody(
      scope,
      'profile',
      input.profile,
    );
    return { text: ticket, body, media: undefined };
  }
  if (!input.text) throw new Error('Invalid experimental direct text');
  if (new TextEncoder().encode(input.text).length > 8 * 1024) {
    if (input.viewOnceHash)
      throw new Error('Protected view-once descriptor exceeds the limit.');
    const { ticket, body } = await sealProtectedBody(scope, 'text', input.text);
    return { text: ticket, body, media: undefined };
  }
  return { text: input.text, media: undefined, body: undefined };
}

async function contentBindings(
  input: ProtectedSend,
  content: Pick<
    Awaited<ReturnType<typeof contentForMessage>>,
    'media' | 'body'
  >,
) {
  const { media, body } = content;
  return {
    ...(media ? { mediaHash: await protectedMediaHash(media) } : {}),
    ...(body
      ? { bodyHash: await protectedBodyHash(body), bodyKind: body.kind }
      : {}),
    ...(input.attachment && input.socialMedia
      ? { socialMedia: input.socialMedia }
      : {}),
    ...(input.viewOnceHash ? { viewOnceHash: input.viewOnceHash } : {}),
    ...(input.relation ? { relation: input.relation } : {}),
  };
}

export async function prepareProtectedMessage(
  input: ProtectedSend,
): Promise<PreparedProtectedText> {
  const { runtime, sender, participants, id, senderDevice } = input;
  const scope: ConversationScope = {
    suite: runtimeSuite(runtime),
    id,
    senderDevice,
    senderAccount: participants.sender.directory.accountId,
    recipientAccount: participants.recipient.directory.accountId,
  };
  const { text, media, body } = await contentForMessage(input, scope);
  const devices = (
    await Promise.all([
      verifiedArchiveAccesses(runtime, participants.sender),
      verifiedArchiveAccesses(runtime, participants.recipient),
    ])
  ).flat();
  const senderKey = encode(sender.signing_key());
  if (
    !devices.some(
      ({ device, signingKey }) =>
        device.accountId === scope.senderAccount &&
        device.deviceId === senderDevice &&
        signingKey === senderKey,
    )
  )
    throw new Error('Experimental sender key is unavailable.');
  const sealed = await archiveTextForDevices(
    {
      runtime,
      sender,
      scope,
      text,
      archiveKeys: {
        sender: participants.sender.archiveKey,
        recipient: participants.recipient.archiveKey,
      },
    },
    devices,
  );
  const archive = encodePilotArchive(sealed.archive);
  const envelopes = sealed.envelopes.map(encode);
  const grants = await Promise.all(
    devices.map(async ({ device, keyHash }, index) => ({
      ...device,
      keyHash,
      envelopeHash: await digest(envelopes[index]!),
    })),
  );
  const copy = {
    scope,
    grants,
    senderDirectory: await eventHash(participants.sender.directory),
    recipientDirectory: await eventHash(participants.recipient.directory),
    archiveHash: await protectedArchiveHash(archive),
    ...(await contentBindings(input, { media, body })),
  };
  const { manifest, live, pinOpening } = await prepareManifest(
    input,
    copy,
    text,
  );
  const hash = await protectedDeliveryHash(manifest);
  const publication = {
    manifest,
    archive,
    envelopes,
    ...(live ? { live } : {}),
    ...(media ? { media } : {}),
    ...(body ? { body } : {}),
    signature: encode(sender.sign_statement(protectedDeliveryStatement(hash))),
  };
  if (!pinOpening) return { publication };
  const session = pinOpening(hash);
  return {
    publication,
    confirmOpening(acceptedHash) {
      if (acceptedHash !== hash)
        throw new Error('Experimental MLS opening receipt does not match.');
      return session;
    },
  };
}

export { prepareProtectedMessage as prepareProtectedText };

/** Authenticate every protected archive path before opening any key. */
export async function verifyProtectedCopy(input: {
  runtime: OpenMlsBindings;
  senderKey: Bytes;
  copy: Pick<
    ProtectedPublication,
    'manifest' | 'archive' | 'signature' | 'media' | 'body'
  >;
}): Promise<string> {
  const { runtime, senderKey, copy } = input;
  const { manifest, archive, signature, media, body } = copy;
  const hash = await protectedDeliveryHash(manifest);
  if (
    manifest.archiveHash !== (await protectedArchiveHash(archive)) ||
    manifest.bodyHash !== (body ? await protectedBodyHash(body) : undefined) ||
    manifest.mediaHash !==
      (media ? await protectedMediaHash(media) : undefined) ||
    !runtime.verify_identity_signature(
      senderKey,
      protectedDeliveryStatement(hash),
      base64(signature, pilotSignatureBytes),
    )
  )
    throw new Error('Experimental protected delivery rejected.');
  return hash;
}
export async function readProtectedDelivery(input: {
  runtime: OpenMlsBindings;
  device: ArchiveDevice;
  seed: Bytes;
  senderKey: Bytes;
  scope: ConversationScope;
  delivery: unknown;
}): Promise<{ text: string; hash: string }> {
  const { runtime, device, seed, senderKey, scope } = input;
  const copy = protectedDelivery(input.delivery);
  const { manifest, archive, envelope } = copy;
  const hash = await verifyProtectedCopy({ runtime, senderKey, copy });
  const grant = manifest.grants.find(
    (item) => archiveDeviceId(item) === archiveDeviceId(device),
  );
  if (
    !grant ||
    canonical(scope) !== canonical(manifest.scope) ||
    grant.envelopeHash !== (await digest(envelope))
  ) {
    throw new Error('Experimental protected delivery rejected.');
  }
  const reader = await archiveReader(runtime, manifest.scope.suite);
  if (grant.keyHash !== (await digest(encode(reader.archive_public_key(seed)))))
    throw new Error('Experimental protected delivery rejected.');
  const text = await openArchiveForDevice({
    reader,
    device,
    seed,
    envelope: base64(envelope, 2048),
    record: decodePilotArchive(scope, archive),
  });
  return { text, hash };
}
