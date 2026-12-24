import type { SocialMedia } from '../../shared/social-media/index.ts';
import type { MessageRelation } from '../../shared/daily/index.ts';
import { prepareProtectedDirectOnce } from './direct-view-once.ts';
import type { DirectOnceDraft } from './direct-view-once.ts';
import { AccountError, object } from '../../shared/account/index.ts';
import { eventHash, fingerprint } from '../../shared/devices/index.ts';
import type { DirectoryEvent } from '../../shared/devices/index.ts';
import type { AttachmentContent } from '../../shared/attachments/index.ts';
import { protectedDeliveryHash } from '../../shared/openmls-pilot/protected-delivery.ts';
import type { VaultAuthority } from '../vault-authority/index.ts';
import type { OpenMlsDevice } from './bindings.ts';
import { verifyAccountArchiveKey } from './conversation-authority.ts';
import type { ConversationPort } from './conversation-authority.ts';
import { openPilotDevice } from './device-custody.ts';
import type { LiveConversationSession } from './live-delivery.ts';
import { prepareProtectedMessage } from './protected-delivery.ts';
import {
  captureThreadGroup,
  loadThreadCheckpoint,
  persistThreadCheckpoint,
  restoreThreadGroup,
} from './thread-checkpoint.ts';
import type { ThreadCheckpoint } from './thread-checkpoint.ts';

interface SendConversationScope {
  authority: VaultAuthority;
  peer: string;
  peerHistory: readonly DirectoryEvent[];
  id: string;
  signal: AbortSignal;
  relation?: MessageRelation;
}

export type ConversationMessage = Omit<SendConversationScope, 'signal'> &
  (
    | {
        text: string;
        attachment?: never;
        upload?: never;
        once?: never;
        profile?: never;
      }
    | {
        profile: string;
        text?: never;
        attachment?: never;
        upload?: never;
        once?: never;
      }
    | {
        once: DirectOnceDraft;
        profile?: never;
        text?: never;
        attachment?: never;
        upload?: never;
      }
    | {
        attachment: AttachmentContent;
        profile?: never;
        socialMedia?: SocialMedia;
        upload: (signal: AbortSignal) => Promise<void>;
        text?: never;
        once?: never;
      }
  );
type SendConversationMessage = ConversationMessage & { signal: AbortSignal };

export async function sendConversationMessage(
  port: ConversationPort,
  input: SendConversationMessage,
): Promise<void> {
  const scope = { ...input.authority.session, peer: input.peer };
  const current = await loadThreadCheckpoint(scope);
  try {
    if (current.accepted?.id === input.id) return;
    if (current.pending) await finishPending(port, input, current);
    if (current.accepted?.id === input.id) return;
    input.signal.throwIfAborted();
    if (input.upload) await input.upload(input.signal);
    input.signal.throwIfAborted();
    await createPublication(port, input, current);
    await acceptNewPublication(port, input, current);
  } finally {
    current.group?.snapshot.fill(0);
  }
}

async function finishPending(
  port: ConversationPort,
  input: SendConversationScope,
  current: ThreadCheckpoint,
): Promise<void> {
  try {
    await acceptPublication(port, input, current);
  } catch (error: unknown) {
    if (
      !(error instanceof AccountError) ||
      (error.status !== 409 && !definitiveRejection(error))
    )
      throw error;
    const id = current.pending?.id;
    await reconcilePublication(port, input, current);
    if (
      definitiveRejection(error) &&
      id === input.id &&
      current.accepted?.id !== id
    )
      throw error;
  }
}

function definitiveRejection(error: unknown): error is AccountError {
  return (
    error instanceof AccountError && [400, 403, 413].includes(error.status)
  );
}

async function acceptNewPublication(
  port: ConversationPort,
  input: SendConversationScope,
  current: ThreadCheckpoint,
) {
  try {
    await acceptPublication(port, input, current);
  } catch (error) {
    if (!definitiveRejection(error)) throw error;
    await reconcilePublication(port, input, current);
    if (current.accepted?.id !== input.id) throw error;
  }
}

async function reconcilePublication(
  port: ConversationPort,
  { authority, peer, signal }: SendConversationScope,
  current: ThreadCheckpoint,
): Promise<void> {
  const pending = current.pending;
  if (!pending) throw new Error('OpenMLS publication was not saved.');
  const hash = await publicationReceipt(port, {
    authority,
    peer,
    signal,
    id: pending.id,
  });
  if (hash === null) {
    current.group?.snapshot.fill(0);
    current.group = null;
  } else {
    if (hash !== pending.hash)
      throw new Error('OpenMLS publication receipt does not match.');
    current.accepted = { id: pending.id, hash: pending.hash };
  }
  current.pending = null;
  await persistThreadCheckpoint({ ...authority.session, peer }, current);
}

async function publicationReceipt(
  port: ConversationPort,
  { authority, peer, signal, id }: Omit<SendConversationScope, 'peerHistory'>,
): Promise<string | null> {
  const receipt = object(
    await port.request(
      authority,
      {
        operation: 'protected-receipt',
        directory: authority.directory,
        peer,
        id,
      },
      signal,
    ),
  );
  return receipt['hash'] === null ? null : fingerprint(receipt['hash']);
}

type AttachmentDiscard = Omit<SendConversationScope, 'peerHistory'> & {
  cancelUpload(): Promise<unknown>;
  removeAccepted(hash: string): Promise<void>;
};

/** The attachment store settles cancel versus admission under the sender lock. */
export async function discardConversationAttachment(
  port: ConversationPort,
  input: AttachmentDiscard,
): Promise<void> {
  const { authority, peer, id } = input;
  const scope = { ...authority.session, peer };
  const current = await loadThreadCheckpoint(scope);
  try {
    const state =
      current.pending?.id === id ? current.pending : current.accepted;
    const knownHash = state?.id === id ? state.hash : undefined;
    await cancelUploadOrRemove(port, input, knownHash);
    if (!knownHash) return;
    current.group?.snapshot.fill(0);
    current.group = null;
    if (current.pending?.id === id) current.pending = null;
    await persistThreadCheckpoint(scope, current);
  } finally {
    current.group?.snapshot.fill(0);
  }
}

async function cancelUploadOrRemove(
  port: ConversationPort,
  input: AttachmentDiscard,
  knownHash: string | undefined,
) {
  try {
    await input.cancelUpload();
  } catch (error: unknown) {
    if (!(error instanceof AccountError) || error.status !== 409 || !knownHash)
      throw error;
    const hash = await publicationReceipt(port, input);
    if (hash !== knownHash) throw error;
    await input.removeAccepted(hash);
  }
}

async function createPublication(
  port: ConversationPort,
  input: SendConversationMessage,
  current: ThreadCheckpoint,
): Promise<void> {
  const { authority, peer, id, signal } = input;
  const runtime = await port.runtime();
  const material = await readSendMaterial(port, input, runtime);
  const local = authority.session;
  const group = compatibleGroup(
    current,
    authority.directory,
    await eventHash(material.participants.recipient.directory),
    local.accountId,
  );
  const restored = group
    ? await restoreThreadGroup({ runtime, local, group })
    : null;
  const device = restored?.device ?? (await openPilotDevice(runtime, local));
  try {
    const prepared = await prepareProtectedMessage({
      runtime,
      sender: device,
      senderDevice: local.deviceId,
      ...(input.relation ? { relation: input.relation } : {}),
      id,
      ...(await publicationContent(
        input,
        runtime,
        material.participants.recipient,
      )),
      participants: material.participants,
      ...(restored
        ? { session: restored.live }
        : { packages: material.packages }),
    });
    const { publication } = prepared;
    const hash = await protectedDeliveryHash(publication.manifest);
    const opening = restored?.live ?? prepared.confirmOpening?.(hash);
    rememberGroup(current, opening, device, runtime);
    current.pending = {
      id,
      hash,
      wire: JSON.stringify({ operation: 'publish-protected', publication }),
    };
    signal.throwIfAborted();
    await persistThreadCheckpoint({ ...local, peer }, current);
  } finally {
    device.free();
  }
}

async function publicationContent(
  input: SendConversationMessage,
  runtime: Awaited<ReturnType<ConversationPort['runtime']>>,
  recipient: import('./archive-authority.ts').ArchiveParticipant,
) {
  if (input.once)
    return prepareProtectedDirectOnce(
      {
        runtime,
        id: input.id,
        local: input.authority.session,
        senderDirectory: input.authority.directory,
        recipient,
      },
      input.once,
    );
  if (input.attachment)
    return {
      attachment: input.attachment,
      ...(input.socialMedia ? { socialMedia: input.socialMedia } : {}),
    };
  if (input.profile !== undefined) return { profile: input.profile };
  return { text: input.text };
}

async function readSendMaterial(
  port: ConversationPort,
  { authority, peer, peerHistory, signal }: SendConversationScope,
  runtime: Awaited<ReturnType<ConversationPort['runtime']>>,
) {
  const ownDirectory = authority.events.at(-1);
  const peerDirectory = peerHistory.at(-1);
  if (
    !ownDirectory ||
    peerDirectory?.accountId !== peer ||
    ownDirectory.accountId !== authority.session.accountId
  )
    throw new Error('The messaging directory is unavailable.');
  const material = object(
    await port.request(
      authority,
      {
        operation: 'archive-material',
        directory: authority.directory,
        peer,
      },
      signal,
    ),
  );
  const recovery = object(material['recovery']);
  const [ownKey, peerKey] = await Promise.all([
    verifyAccountArchiveKey({
      runtime,
      proof: recovery['sender'],
      history: authority.events,
    }),
    verifyAccountArchiveKey({
      runtime,
      proof: recovery['recipient'],
      history: peerHistory,
    }),
  ]);
  return {
    participants: {
      sender: {
        directory: ownDirectory,
        accesses: material['sender'],
        archiveKey: ownKey,
      },
      recipient: {
        directory: peerDirectory,
        accesses: material['recipient'],
        archiveKey: peerKey,
      },
    },
    packages: material['packages'],
  };
}

function compatibleGroup(
  current: ThreadCheckpoint,
  ownHead: string,
  peerHead: string,
  accountId: string,
) {
  const group = current.group;
  if (!group) return null;
  const { manifest } = group.opening;
  const ownOpened = manifest.scope.senderAccount === accountId;
  const own = ownOpened
    ? manifest.senderDirectory
    : manifest.recipientDirectory;
  const peer = ownOpened
    ? manifest.recipientDirectory
    : manifest.senderDirectory;
  return own === ownHead && peer === peerHead ? group : null;
}

function rememberGroup(
  current: ThreadCheckpoint,
  live: LiveConversationSession | undefined,
  device: OpenMlsDevice,
  runtime: Awaited<ReturnType<ConversationPort['runtime']>>,
): void {
  const group = live ? captureThreadGroup({ live, device, runtime }) : null;
  current.group?.snapshot.fill(0);
  current.group = group;
}

async function acceptPublication(
  port: ConversationPort,
  input: SendConversationScope,
  current: ThreadCheckpoint,
): Promise<void> {
  const { authority, signal, peer } = input;
  const pending = current.pending;
  if (!pending) throw new Error('OpenMLS publication was not saved.');
  const receipt = object(await port.publish(authority, pending.wire, signal));
  if (fingerprint(receipt['hash']) !== pending.hash)
    throw new Error('OpenMLS publication receipt does not match.');
  current.pending = null;
  current.accepted = { id: pending.id, hash: pending.hash };
  await persistThreadCheckpoint({ ...authority.session, peer }, current);
}
