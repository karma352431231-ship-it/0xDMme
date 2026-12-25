import { openLinkedHandle } from './handle-link-history.ts';
import { openLinkedHistory } from './link-history-read.ts';
import { openProtectedBody } from './body.ts';
import type { ProtectedBodyBlock } from '../../shared/openmls-pilot/body.ts';
import { decodeDailyText } from '../../shared/daily/index.ts';
import type { MessageRelation } from '../../shared/daily/index.ts';
import { base64, object } from '../../shared/account/index.ts';
import { eventHash } from '../../shared/devices/index.ts';
import type { DirectoryEvent } from '../../shared/devices/index.ts';
import { archiveAccess } from '../../shared/openmls-pilot/archive-access.ts';
import { liveRosterMember } from '../../shared/openmls-pilot/live-delivery.ts';
import type { ProtectedMediaBlock } from '../../shared/openmls-pilot/media.ts';
import {
  encodedArchive,
  pilotPublicKeyBytes,
} from '../../shared/openmls-pilot/index.ts';
import {
  protectedDelivery,
  protectedDeliveryMedia,
  protectedDeliveryBody,
  protectedManifest,
} from '../../shared/openmls-pilot/protected-delivery.ts';
import type { ProtectedManifest } from '../../shared/openmls-pilot/protected-delivery.ts';
import type { VaultAuthority } from '../vault-authority/index.ts';
import { withArchiveSeed } from './archive-key-store.ts';
import { readDirectArchive } from './archive.ts';
import type { Bytes, OpenMlsBindings } from './bindings.ts';
import { senderSigningKey } from './conversation-authority.ts';
import type { ConversationPort } from './conversation-authority.ts';
import {
  openPooledPilotKeyPackage,
  retirePilotPackages,
} from './device-package-pool.ts';
import { readLiveConversation } from './live-delivery.ts';
import { openProtectedMedia } from './media.ts';
import {
  readProtectedDelivery,
  verifyProtectedCopy,
} from './protected-delivery.ts';
import { eraseRecoveryMaterial } from './recovery.ts';
import { storedRecoveryMaterial } from './recovery-material-store.ts';
import {
  captureThreadGroup,
  loadThreadCheckpoint,
  persistThreadCheckpoint,
  restoreThreadGroup,
} from './thread-checkpoint.ts';
import type { ThreadCheckpoint } from './thread-checkpoint.ts';
import { decodePilotArchive } from './transport.ts';

export interface ProtectedTextView {
  id: string;
  kind: 'text' | 'attachment' | 'profile';
  text: string;
  hash: string;
  sentAt: number;
  sequence: number;
  author: string;
  relation?: MessageRelation;
  own: boolean;
  peer: string;
  received: boolean;
}

export interface ReadConversationText {
  authority: VaultAuthority;
  peer: string;
  peerHistory: readonly DirectoryEvent[];
  before: string | null;
  message?: string;
  advance?: boolean;
  profileOnly?: boolean;
  latest?: boolean;
  privateAuthority?: VaultAuthority;
  signal: AbortSignal;
}

interface ThreadReader {
  runtime: OpenMlsBindings;
  port: ConversationPort;
  input: ReadConversationText;
  current: ThreadCheckpoint;
  directories: ReadonlyMap<string, DirectoryEvent>;
  rootSeed: Bytes | null;
  deviceSeed: Bytes;
  retiredPackages: Set<string>;
}

export interface ProtectedPage {
  items: ProtectedTextView[];
  next: string | null;
  /** The server's fingerprint of the latest page, when this is that page. */
  head?: string;
}

function readHead(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/u.test(value))
    throw new Error('The protected history page head is invalid.');
  return value;
}

/** Which rows the latest page holds now, without reading any of them. */
export async function readConversationHead(
  port: ConversationPort,
  input: { authority: VaultAuthority; peer: string; signal: AbortSignal },
): Promise<string> {
  const { authority, peer, signal } = input;
  const result = object(
    await port.request(
      authority,
      {
        operation: 'protected-thread',
        directory: authority.directory,
        peer,
        before: null,
        head: true,
      },
      signal,
    ),
  );
  return readHead(result['head']);
}

function readCursor(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{1,19}$/u.test(value))
    throw new Error('The protected history page cursor is invalid.');
  return value;
}

export async function readConversationText(
  port: ConversationPort,
  input: ReadConversationText,
): Promise<ProtectedPage> {
  const { authority, peer, before, signal } = input;
  const locator = authority.session;
  const scope = { ...locator, peer };
  const runtime = await port.runtime();
  const result = object(
    await port.request(
      authority,
      {
        operation: 'protected-thread',
        directory: authority.directory,
        peer,
        before,
        ...(input.message ? { message: input.message } : {}),
        ...(input.profileOnly ? { profileOnly: true } : {}),
        ...(input.latest ? { latest: true } : {}),
      },
      signal,
    ),
  );
  const entries: unknown = result['items'];
  if (!Array.isArray(entries) || entries.length > 16 * 6)
    throw new Error('The protected history page is invalid.');
  const directories = new Map(
    await Promise.all(
      [...authority.events, ...input.peerHistory].map(
        async (event) => [await eventHash(event), event] as const,
      ),
    ),
  );
  const material = await storedRecoveryMaterial(locator);
  try {
    const current = await loadThreadCheckpoint(scope);
    try {
      const items = await withArchiveSeed(locator, (deviceSeed) =>
        readPage(
          {
            runtime,
            port,
            input,
            current,
            directories,
            rootSeed: material?.seed ?? null,
            deviceSeed,
            retiredPackages: new Set(),
          },
          entries,
        ),
      );
      return {
        items,
        next: result['next'] === null ? null : readCursor(result['next']),
        ...(result['head'] === undefined
          ? {}
          : { head: readHead(result['head']) }),
      };
    } finally {
      current.group?.snapshot.fill(0);
    }
  } finally {
    if (material) eraseRecoveryMaterial(material);
  }
}

async function readPage(
  reader: ThreadReader,
  entries: readonly unknown[],
): Promise<ProtectedTextView[]> {
  const items: ProtectedTextView[] = [];
  const { input, current, retiredPackages } = reader;
  const previous = current.group?.opening.manifest;
  if (previous) {
    const hash = liveRosterMember(
      previous.roster,
      input.authority.session,
    )?.packageHash;
    if (hash) retiredPackages.add(hash);
  }
  const before = current.receivedThrough;
  for (const raw of [...entries].reverse()) {
    input.signal.throwIfAborted();
    const entry = object(raw);
    const item = await readEntry(reader, entry);
    if (item) items.push(item);
  }
  if (before !== current.receivedThrough)
    await persistThreadCheckpoint(
      { ...input.authority.session, peer: input.peer },
      current,
    );
  await retirePilotPackages(input.authority.session, [...retiredPackages]);
  return items;
}

function assertConversation(
  manifest: ProtectedManifest,
  input: ReadConversationText,
): boolean {
  const { senderAccount, recipientAccount } = manifest.scope;
  const local = input.authority.session.accountId;
  const own = senderAccount === local;
  if (
    (own ? recipientAccount : senderAccount) !== input.peer ||
    (!own && recipientAccount !== local)
  )
    throw new Error('The protected message belongs to another conversation.');
  return own;
}

async function readEntry(
  reader: ThreadReader,
  entry: Record<string, unknown>,
): Promise<ProtectedTextView | null> {
  const { input } = reader;
  const { manifest, own, senderKey } = await authenticateEntry(reader, entry);
  const { scope } = manifest;
  const media = protectedDeliveryMedia(manifest, entry['media']);
  const body = protectedDeliveryBody(manifest, entry['body']);
  const opened = await readCopy(reader, {
    entry,
    manifest,
    senderKey,
    media,
    body,
  });
  if (!opened) return null;
  const text = await displayText(manifest, {
    media,
    body,
    ticket: opened.text,
  });
  await commitRead(reader, { entry, manifest, senderKey, opened, own });
  return {
    id: scope.id,
    kind: media ? 'attachment' : (body?.kind ?? 'text'),
    text,
    hash: opened.hash,
    own,
    author: scope.senderAccount,
    sequence: Number(readCursor(entry['sequence'])),
    ...(manifest.relation ? { relation: manifest.relation } : {}),
    peer: input.peer,
    sentAt: Date.parse(String(entry['accepted_at'])),
    received: entry['recipient_received'] === true,
  };
}

async function displayText(
  manifest: ProtectedManifest,
  input: {
    media: ProtectedMediaBlock | undefined;
    body: ProtectedBodyBlock | undefined;
    ticket: string;
  },
): Promise<string> {
  const { media, body, ticket } = input;
  if (media)
    return JSON.stringify(
      await openProtectedMedia({
        scope: manifest.scope,
        block: media,
        ticket,
        ...(manifest.socialMedia ? { social: manifest.socialMedia } : {}),
      }),
    );
  const text = body
    ? await openProtectedBody(manifest.scope, body, ticket)
    : ticket;
  if (manifest.bodyKind !== 'profile') assertOnceDescriptor(manifest, text);
  return text;
}
async function commitRead(
  reader: ThreadReader,
  proof: {
    entry: Record<string, unknown>;
    manifest: ProtectedManifest;
    senderKey: Bytes;
    opened: { text: string; hash: string };
    own: boolean;
  },
) {
  const { input } = reader;
  const { entry, manifest, senderKey, opened, own } = proof;
  // A single copy says nothing about the ones before it.
  const single = !!input.message || input.profileOnly || input.latest;
  if (!single || input.advance)
    await trackOpenedCopy(reader, {
      entry,
      manifest,
      senderKey,
      text: opened.text,
    });
  if (!own && entry['received'] === false)
    await acknowledge(reader, manifest.scope.id, opened.hash);
}

function assertOnceDescriptor(manifest: ProtectedManifest, text: string): void {
  if (manifest.mediaHash) return;
  const daily = decodeDailyText(text);
  if (
    manifest.viewOnceHash !== daily.viewOnce?.hash ||
    (daily.viewOnce && daily.text !== '')
  )
    throw new Error('Protected view-once descriptor differs.');
}

async function trackOpenedCopy(
  reader: ThreadReader,
  proof: {
    entry: Record<string, unknown>;
    manifest: ProtectedManifest;
    senderKey: Bytes;
    text: string;
  },
): Promise<void> {
  const { current, input } = reader;
  const { entry, manifest, senderKey, text } = proof;
  const sequence = readCursor(entry['sequence']);
  if (current.pending || BigInt(sequence) <= BigInt(current.receivedThrough))
    return;
  if (
    manifest.scope.senderDevice !== input.authority.session.deviceId &&
    manifest.version !== 1 &&
    entry['envelope'] !== null &&
    !entry['handle_link'] &&
    !entry['link_proof']
  )
    await applyLiveCopy(reader, { manifest, senderKey, text });
  current.receivedThrough = sequence;
}

async function authenticateEntry(
  { input, runtime, directories }: ThreadReader,
  entry: Record<string, unknown>,
) {
  const manifest = protectedManifest(entry['manifest']);
  const own = assertConversation(manifest, input);
  const { scope } = manifest;
  const sender = archiveAccess(entry['sender_access']);
  const directory = directories.get(manifest.senderDirectory);
  if (
    !directory ||
    sender.body.accountId !== scope.senderAccount ||
    sender.body.deviceId !== scope.senderDevice
  )
    throw new Error('The protected message sender authority is unavailable.');
  const senderKey = await senderSigningKey({
    runtime,
    directory,
    access: sender,
  });
  return { manifest, own, senderKey };
}

interface CopyRead {
  entry: Record<string, unknown>;
  manifest: ProtectedManifest;
  senderKey: Bytes;
  media: ProtectedMediaBlock | undefined;
  body: ProtectedBodyBlock | undefined;
}
function threadCopy(input: CopyRead) {
  const { entry, manifest, media, body } = input;
  const archive = encodedArchive(entry['archive'], manifest.scope);
  if (!('version' in archive) || typeof entry['signature'] !== 'string')
    throw new Error('Protected archive format differs.');
  return {
    manifest,
    archive,
    signature: entry['signature'],
    ...(media ? { media } : {}),
    ...(body ? { body } : {}),
  };
}
async function readCopy(
  reader: ThreadReader,
  input: CopyRead,
): Promise<{ text: string; hash: string } | null> {
  const { runtime, deviceSeed, rootSeed } = reader,
    { entry, manifest, senderKey } = input,
    authority = reader.input.authority;
  const copy = threadCopy(input);
  if (entry['handle_link']) {
    const privateAuthority = reader.input.privateAuthority;
    if (!privateAuthority) throw new Error('Linked handle archive differs.');
    return openLinkedHandle({
      runtime,
      handle: authority,
      privateAuthority,
      seed: deviceSeed,
      senderKey,
      copy,
      entry,
    });
  }
  if (entry['envelope'] !== null && entry['link_proof'])
    return openLinkedHistory({
      runtime,
      authority,
      seed: deviceSeed,
      senderKey,
      copy,
      entry,
    });
  if (entry['envelope'] !== null)
    return readProtectedDelivery({
      runtime,
      seed: deviceSeed,
      device: authority.session,
      senderKey,
      scope: manifest.scope,
      delivery: { ...copy, envelope: entry['envelope'] },
    });
  if (!rootSeed) return null;
  const hash = await verifyProtectedCopy({ runtime, senderKey, copy });
  const text = await readDirectArchive({
    runtime,
    seed: rootSeed,
    senderKey,
    expected: manifest.scope,
    accountId: authority.session.accountId,
    record: decodePilotArchive(manifest.scope, copy.archive),
  });
  return { text, hash };
}

async function acknowledge(
  { port, input }: ThreadReader,
  id: string,
  hash: string,
): Promise<void> {
  const { authority, signal } = input;
  await port.request(
    authority,
    {
      operation: 'acknowledge-protected',
      id,
      hash,
      directory: authority.directory,
    },
    signal,
  );
}

async function applyLiveCopy(
  reader: ThreadReader,
  proof: {
    manifest: Exclude<ProtectedManifest, { version: 1 }>;
    senderKey: Bytes;
    text: string;
  },
): Promise<void> {
  const { port, runtime, current, input } = reader;
  const { authority, signal } = input;
  const { manifest, senderKey, text } = proof;
  const local = authority.session;
  const response = await port.request(
    authority,
    {
      operation: 'protected-delivery',
      id: manifest.scope.id,
      directory: authority.directory,
    },
    signal,
  );
  const packet = protectedDelivery(response);
  if (!packet.live) return;
  if (manifest.version === 2) {
    await joinOpening(reader, { manifest, senderKey, text, response });
    return;
  }
  const group = current.group;
  if (!group || group.opening.hash !== manifest.opening.hash) return;
  const { device, live } = await restoreThreadGroup({ runtime, local, group });
  try {
    if (
      (await live.read({ scope: manifest.scope, delivery: response })).text !==
      text
    )
      throw new Error('The OpenMLS message differs from its protected copy.');
    current.group = captureThreadGroup({ runtime, device, live });
    group.snapshot.fill(0);
  } finally {
    device.free();
  }
}

async function joinOpening(
  reader: ThreadReader,
  proof: {
    manifest: Extract<ProtectedManifest, { version: 2 }>;
    senderKey: Bytes;
    text: string;
    response: unknown;
  },
): Promise<void> {
  const { runtime, current, input } = reader;
  const { manifest, senderKey, text, response } = proof;
  const local = input.authority.session;
  const member = liveRosterMember(manifest.roster, local);
  if (!member?.packageHash) return;
  const directory =
    manifest.scope.senderAccount === local.accountId
      ? manifest.senderDirectory
      : manifest.recipientDirectory;
  const device = await openPooledPilotKeyPackage(
    { runtime, locator: local, directory },
    base64(member.signingKey, pilotPublicKeyBytes),
    member.packageHash,
  );
  if (!device) return;
  try {
    const opened = await readLiveConversation({
      runtime,
      device,
      accountDevice: local,
      senderKey,
      scope: manifest.scope,
      delivery: response,
    });
    if (opened.text !== text)
      throw new Error('The OpenMLS opening differs from its protected copy.');
    current.group?.snapshot.fill(0);
    current.group = captureThreadGroup({
      runtime,
      device,
      live: opened.session,
    });
    reader.retiredPackages.add(member.packageHash);
  } finally {
    device.free();
  }
}
