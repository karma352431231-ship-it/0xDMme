import {
  linkedEphemeralReference,
  verifyEphemeralCopy,
} from './ephemeral-link-history.ts';
import { protectedStatusGrantContext } from '../../shared/status/index.ts';
import { base64, encode, object } from '../../shared/account/index.ts';
import { canonical, digest, eventHash } from '../../shared/devices/index.ts';
import type { DirectoryEvent } from '../../shared/devices/index.ts';
import { archiveAccess } from '../../shared/openmls-pilot/archive-access.ts';
import { pilotSignatureBytes } from '../../shared/openmls-pilot/index.ts';
import {
  protectedStatusStatement,
  statusContentRefs,
  statusEnvelope,
  statusEnvelopeProof,
  statusIsActive,
  statusPacket,
  statusPacketProof,
  verifyStatusEnvelope,
  verifyStatusPacket,
} from '../../shared/status/index.ts';
import type {
  ProtectedStatusEnvelope,
  ProtectedStatusPacket,
  StatusPacket,
} from '../../shared/status/index.ts';
import type { VaultAuthority } from '../vault-authority/index.ts';
import type { OpenMlsBindings, OpenMlsDevice } from './bindings.ts';
import type { ConversationPort } from './conversation-authority.ts';
import {
  senderSigningKey,
  verifyAccountArchiveKey,
} from './conversation-authority.ts';
import { openPilotDevice } from './device-custody.ts';
import type { PilotConversations } from './conversations.ts';
import { verifiedReadyAccesses } from './archive-authority.ts';
import {
  withRecipientGrantSeed,
  wrapRecipientGrants,
} from './recipient-grants.ts';

const encoder = new TextEncoder();
/** Well-formed placeholders replaced once the statement has been signed. */
const unsigned = () => ({
  signature: encode(new Uint8Array(64)),
  pqSignature: encode(new Uint8Array(pilotSignatureBytes)),
});
type StatusScope = Pick<
  ProtectedStatusPacket,
  'id' | 'author' | 'deviceId' | 'directory' | 'authorityRevision' | 'kind'
>;
function contentContext(scope: StatusScope) {
  return encoder.encode(
    canonical([
      '0xDMme protected status content v2',
      scope.id,
      scope.author,
      scope.deviceId,
      scope.directory,
      scope.kind,
    ]),
  );
}
interface StatusDraft {
  authority: VaultAuthority;
  id: string;
  kind: StatusPacket['kind'];
  text: string;
}
export class ProtectedStatusEncryption {
  private readonly runtime: OpenMlsBindings;
  private readonly device: OpenMlsDevice;
  private readonly sealed: Omit<
    ProtectedStatusPacket,
    'version' | 'publishedAt' | 'audienceHead' | 'signature' | 'pqSignature'
  >;
  private readonly raw: Uint8Array<ArrayBuffer>;
  private constructor(
    runtime: OpenMlsBindings,
    device: OpenMlsDevice,
    sealed: ProtectedStatusEncryption['sealed'],
    raw: Uint8Array<ArrayBuffer>,
  ) {
    this.runtime = runtime;
    this.device = device;
    this.sealed = sealed;
    this.raw = raw;
  }
  static async create(
    runtime: OpenMlsBindings,
    input: StatusDraft,
  ): Promise<ProtectedStatusEncryption> {
    const refs = statusContentRefs(input.kind, input.text);
    const { authority } = input;
    const scope = {
      id: input.id,
      author: authority.session.accountId,
      deviceId: authority.session.deviceId,
      directory: authority.directory,
      authorityRevision: authority.events.length,
      kind: input.kind,
    };
    const raw = crypto.getRandomValues(new Uint8Array(32));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const bytes = encoder.encode(input.text);
    try {
      const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, [
        'encrypt',
      ]);
      const ciphertext = new Uint8Array(
        await crypto.subtle.encrypt(
          { name: 'AES-GCM', iv, additionalData: contentContext(scope) },
          key,
          bytes,
        ),
      );
      const device = await openPilotDevice(runtime, authority.session);
      return new ProtectedStatusEncryption(
        runtime,
        device,
        {
          ...scope,
          content: { iv: encode(iv), ciphertext: encode(ciphertext) },
          ...(refs ? { attachments: refs } : {}),
        },
        raw,
      );
    } catch (error) {
      raw.fill(0);
      throw error;
    } finally {
      bytes.fill(0);
    }
  }
  private ended = false;
  private assertAuthority(authority: VaultAuthority) {
    if (
      this.ended ||
      authority.session.accountId !== this.sealed.author ||
      authority.session.deviceId !== this.sealed.deviceId ||
      authority.directory !== this.sealed.directory
    )
      throw new Error('Status session changed or ended.');
  }
  async recipient(input: {
    authority: VaultAuthority;
    history: DirectoryEvent[];
    material: unknown;
  }): Promise<ProtectedStatusEnvelope> {
    this.assertAuthority(input.authority);
    const directory = input.history.at(-1);
    const material = object(input.material);
    if (!directory || material['accountId'] !== directory.accountId)
      throw new Error('Protected status recipient authority differs.');
    const recipient = {
      accountId: directory.accountId,
      directory: await eventHash(directory),
      authorityRevision: directory.revision,
    };
    const scope = {
      id: this.sealed.id,
      author: this.sealed.author,
      deviceId: this.sealed.deviceId,
      directory: this.sealed.directory,
      authorityRevision: this.sealed.authorityRevision,
      contentHash: await digest(canonical(this.sealed.content)),
    };
    const archiveKey = await verifyAccountArchiveKey({
      runtime: this.runtime,
      proof: material['recovery'],
      history: input.history,
    });
    const grants = await wrapRecipientGrants({
      runtime: this.runtime,
      participant: { directory, archiveKey, accesses: material['accesses'] },
      raw: this.raw,
      accesses: verifiedReadyAccesses,
      context: (device) =>
        protectedStatusGrantContext(scope, recipient, device),
    });
    const envelope = statusEnvelope({
      version: 2,
      ...scope,
      recipient: { ...recipient, grants },
      ...unsigned(),
    });
    if (envelope.version !== 2)
      throw new Error('Protected status recipient differs.');
    envelope.pqSignature = encode(
      this.device.sign_statement(protectedStatusStatement(envelope)),
    );
    envelope.signature = await input.authority.sign(
      statusEnvelopeProof(envelope),
    );
    return envelope;
  }
  async publish(input: {
    authority: VaultAuthority;
    publishedAt: number;
    audienceHead: string;
  }): Promise<ProtectedStatusPacket> {
    this.assertAuthority(input.authority);
    const packet = statusPacket({
      version: 2,
      ...this.sealed,
      publishedAt: input.publishedAt,
      audienceHead: input.audienceHead,
      ...unsigned(),
    });
    if (packet.version !== 2)
      throw new Error('Protected status format differs.');
    packet.pqSignature = encode(
      this.device.sign_statement(protectedStatusStatement(packet)),
    );
    packet.signature = await input.authority.sign(statusPacketProof(packet));
    return packet;
  }
  close(): void {
    if (this.ended) return;
    this.ended = true;
    this.raw.fill(0);
    this.device.free();
  }
}

interface ReadStatus {
  authority: VaultAuthority;
  packet: ProtectedStatusPacket;
  envelope: ProtectedStatusEnvelope;
  publisher: unknown;
  linked?: unknown;
  history: readonly DirectoryEvent[];
  now: number;
}
async function verifyPublisher(runtime: OpenMlsBindings, input: ReadStatus) {
  const { packet, envelope } = input;
  const origin = input.history[packet.authorityRevision - 1];
  if (!origin) throw new Error('Status origin incomplete.');
  await verifyStatusPacket(packet, origin);
  await verifyStatusEnvelope(envelope, origin);
  const access = archiveAccess(input.publisher);
  const history = await Promise.all(
    input.history.map(async (event) => ({
      event,
      head: await eventHash(event),
    })),
  );
  const binding = history.find(
    ({ head }) => head === access.body.directory,
  )?.event;
  if (
    !binding ||
    access.body.accountId !== packet.author ||
    access.body.deviceId !== packet.deviceId
  )
    throw new Error('Protected status publisher differs.');
  const key = await senderSigningKey({ runtime, directory: binding, access });
  for (const proof of [packet, envelope])
    if (
      !runtime.verify_identity_signature(
        key,
        protectedStatusStatement(proof),
        base64(proof.pqSignature, pilotSignatureBytes),
      )
    )
      throw new Error('Protected status signature differs.');
}
async function openProtectedStatus(
  runtime: OpenMlsBindings,
  input: ReadStatus,
): Promise<string> {
  const { packet, envelope, authority } = input;
  await verifyPublisher(runtime, input);
  if (
    !statusIsActive({ publishedAt: packet.publishedAt, now: input.now }) ||
    envelope.id !== packet.id ||
    envelope.author !== packet.author ||
    envelope.deviceId !== packet.deviceId ||
    envelope.directory !== packet.directory ||
    envelope.recipient.accountId !== authority.session.accountId ||
    envelope.contentHash !== (await digest(canonical(packet.content)))
  )
    throw new Error('Status expired or outside the authorized audience.');
  return withRecipientGrantSeed(
    authority.session,
    [
      ...envelope.recipient.grants.grants,
      ...(linkedEphemeralReference(input.linked)
        ? [linkedEphemeralReference(input.linked)!]
        : []),
    ],
    async (deviceId, seed, keyHash) => {
      if ((await digest(encode(runtime.archive_public_key(seed)))) !== keyHash)
        throw new Error('Protected status recipient key differs.');
      const grant = envelope.recipient.grants.grants.find(
        (value) => value.deviceId === deviceId && value.keyHash === keyHash,
      );
      const wrapped =
        grant?.envelope ??
        (await verifyEphemeralCopy({
          runtime,
          local: authority.session,
          authority,
          seed,
          keyHash,
          kind: 'status',
          id: packet.id,
          hash: await digest(canonical(envelope)),
          linked: input.linked,
        }));
      const raw = runtime.open_archive_key(
        seed,
        protectedStatusGrantContext(envelope, envelope.recipient, {
          accountId: authority.session.accountId,
          deviceId,
        }),
        base64(wrapped, 2048),
      );
      try {
        const key = await crypto.subtle.importKey(
          'raw',
          raw,
          'AES-GCM',
          false,
          ['decrypt'],
        );
        const clear = new Uint8Array(
          await crypto.subtle.decrypt(
            {
              name: 'AES-GCM',
              iv: base64(packet.content['iv'], 12),
              additionalData: contentContext(packet),
            },
            key,
            base64(packet.content['ciphertext'], 3000016),
          ),
        );
        try {
          const text = new TextDecoder('utf-8', { fatal: true }).decode(clear);
          const refs = statusContentRefs(packet.kind, text);
          if (canonical(refs ?? []) !== canonical(packet.attachments ?? []))
            throw new Error('Protected status media differs.');
          return text;
        } finally {
          clear.fill(0);
        }
      } finally {
        raw.fill(0);
      }
    },
  );
}
export class PilotStatus {
  private readonly port: ConversationPort;
  private readonly devices: Pick<PilotConversations, 'activate'>;
  constructor(
    port: ConversationPort,
    devices: Pick<PilotConversations, 'activate'>,
  ) {
    this.port = port;
    this.devices = devices;
  }
  async create(input: StatusDraft): Promise<ProtectedStatusEncryption> {
    await this.devices.activate(input.authority, AbortSignal.timeout(45000));
    return ProtectedStatusEncryption.create(await this.port.runtime(), input);
  }
  async open(input: ReadStatus): Promise<string> {
    return openProtectedStatus(await this.port.runtime(), input);
  }
}
