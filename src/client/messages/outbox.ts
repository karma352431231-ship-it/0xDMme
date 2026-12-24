import type { ProtectedDirectOncePayload } from '../openmls-pilot/index.ts';
import { refreshSendMaterial } from '../send-material/index.ts';
import {
  privateSendContext,
  privateSendBatch,
  privateSendPoint,
  privateSendSpan,
  measurePrivateSend,
  linkPrivateBatch,
} from '../chat-sync-diagnostics/index.ts';
import type { PrivateSendContext } from '../chat-sync-diagnostics/index.ts';
import { networkAvailable } from '../connectivity/index.ts';
import {
  traceSend,
  measureSend,
  traceOutboxDispatch,
} from '../chat-sync-diagnostics/index.ts';
import { AccountError } from '../../shared/account/index.ts';
import type { AccountSession } from '../../shared/account/index.ts';
import { canonical, digest } from '../../shared/devices/index.ts';
import type {
  MessagePacket,
  RecoveryKey,
} from '../../shared/messages/index.ts';
import { recoveryKey, verifyRecoveryKey } from '../../shared/messages/index.ts';
import type { MessageRelation } from '../../shared/daily/index.ts';
import {
  attachmentContent,
  chatFileLimit,
} from '../../shared/attachments/index.ts';
import {
  stageAttachment,
  uploadAttachments,
  forgetAttachment,
  retainAttachment,
} from '../attachments/index.ts';
import type { AttachmentSelection } from '../attachments/index.ts';
import type {
  VaultAccess,
  VaultAuthority,
  VaultWorkOptions,
} from '../vault-authority/index.ts';
import { withDraftVault } from '../vault-authority/index.ts';
import type { MessageCrypto } from '../message-crypto/index.ts';
import {
  localGet,
  localPut,
  localPage,
  sealLocal,
  openLocal,
  enqueueOutbox,
  enqueueOutboxBatch,
  outboxPage,
  removeOutbox,
} from '../message-storage/index.ts';
import type { LocalCipher } from '../message-storage/index.ts';
import type { TextDraft } from '../text-send/index.ts';
import { WorkInterruption } from '../synchronization-work/index.ts';
import { encodeProfileCard, profileCard } from '../message-profile/index.ts';
import type { ProfileCard } from '../message-profile/index.ts';
import { PinnedSendBatch, sendPinnedBatch } from './send-batch.ts';
import type { SendPreparation } from './send-batch.ts';
import { syncMessageApi as messageApi } from './sync-transport.ts';
import { sealProfileChunks } from './profile-chunks.ts';
import {
  prepareViewOnceContents,
  sealViewOnceDraft,
  openViewOnceDraft,
  prepareViewOnce,
  viewOnceDescriptor,
  uploadViewOnce,
} from '../view-once/index.ts';
import type { PreparedViewOnce } from '../view-once/index.ts';
import { t } from '../../shared/i18n/index.ts';
import { encodeDailyText } from '../../shared/daily/index.ts';
import type { SubmissionItem, StagedMedia } from './attachment-submissions.ts';

interface SendAuthority {
  session: () => Readonly<AccountSession> | null;
  current: () => number;
  guard: (generation: number) => void;
  pinsLoaded: (generation: number) => boolean;
  ownDirectory: (peers: readonly string[]) => 'fresh' | 'reuse';
  loadPins: (options?: VaultWorkOptions) => Promise<void>;
  savePins: (options?: VaultWorkOptions) => Promise<void>;
  preparation: (
    authority: VaultAuthority,
    generation: number,
    peer: string,
    diagnostic?: PrivateSendContext,
  ) => Promise<SendPreparation>;
  encrypted: (
    a: VaultAuthority,
    input: {
      peer: string;
      history: import('../../shared/devices/index.ts').DirectoryEvent[];
      own: RecoveryKey;
      recipient: RecoveryKey;
      retention: number | undefined;
    },
  ) => Promise<void>;
  invalidate: (peer: string) => void;
  encryption: (
    authority: VaultAuthority,
    generation: number,
    options: {
      diagnostic: PrivateSendContext | undefined;
      recovery: { raw: unknown } | undefined;
    },
  ) => Promise<{ own: RecoveryKey; machine: MessageCrypto }>;
}
interface OutboxEntry {
  viewOnce?: boolean;
  viewOncePayload?: PreparedViewOnce;
  protectedOnce?: ProtectedDirectOncePayload;
  outboxOrder?: string;
  createdAt?: number;
  relation?: MessageRelation;
  id: string;
  peer: string;
  draft: LocalCipher[];
  kind: MessagePacket['kind'];
  packet: MessagePacket | null;
  transferStarted?: boolean;
}
type PilotText = import('../openmls-pilot/index.ts').PilotConversations;
interface OutboxTransmission {
  batch: PinnedSendBatch;
  attempt: number;
  generation: number;
  options: VaultWorkOptions;
  yieldAfterMessage?: (() => boolean) | undefined;
}
interface SendContext {
  diagnostic?: PrivateSendContext | undefined;
  a: VaultAuthority;
  api: (op: string, d: Record<string, unknown>) => Promise<unknown>;
  own: RecoveryKey;
  machine: MessageCrypto;
  generation: number;
  name: string;
  value: OutboxEntry;
  preparation: SendPreparation;
}
/** Owns encrypted outgoing records from admission through transfer, retry,
 * reconciliation and removal. Session/identity verification and SDK opening
 * stay behind the existing authority; this owner closes every machine it opens. */
export class MessageOutbox {
  private readonly access: VaultAccess;
  private readonly authority: SendAuthority;
  private readonly published: (value: { id: string; peer: string }) => void;
  private readonly protectedText: PilotText | undefined;
  constructor(options: {
    access: VaultAccess;
    authority: SendAuthority;
    published: MessageOutbox['published'];
    protectedText?: PilotText;
  }) {
    this.access = options.access;
    this.protectedText = options.protectedText;
    this.authority = options.authority;
    this.published = options.published;
  }
  /** The verified reader has already authenticated this deletion. */
  forgetDeleted(scope: string, id: string): Promise<void> {
    return removeOutbox(scope, `outbox:${id}`);
  }
  async compose(
    peer: string,
    text: string,
    kind: MessagePacket['kind'] = 'text',
    provided?: string | { id: string; relation: MessageRelation },
  ): Promise<void> {
    const generation = this.authority.current();
    await this.access.withVault(!networkAvailable(), async (a) => {
      this.authority.guard(generation);
      const id =
          (typeof provided === 'object' ? provided.id : provided) ??
          crypto.randomUUID(),
        draft = await this.sealDraft(a, id, text, kind),
        outbox: OutboxEntry = {
          id,
          peer,
          draft,
          kind,
          packet: null,
          ...(typeof provided === 'object'
            ? { relation: provided.relation }
            : {}),
        };
      await localPut(
        a.session.accountId,
        `outbox:${id}`,
        outbox,
        draft.reduce((total, chunk) => total + chunk.bytes.length, 0) + 512,
      );
    });
  }
  /** Local ciphertext admission only; SDK selection/publication stay exclusive. */
  async queueText(input: TextDraft): Promise<void> {
    traceSend('submit', input.id);
    const generation = this.authority.current();
    const session = this.authority.session();
    if (!session) throw new WorkInterruption('session');
    const { accountId, deviceId } = session;
    // Admission only needs the verified local keyring. Publication still
    // opens fresh online authority and verifies the intended recipient.
    await withDraftVault(
      this.access,
      { accountId, deviceId },
      async (a) => {
        this.authority.guard(generation);
        const draft = [
          await measureSend(
            'draft-seal',
            () => sealLocal(a, input.id, input.text),
            input.id,
          ),
        ];
        this.authority.guard(generation);
        await enqueueOutbox({
          scope: accountId,
          id: input.id,
          value: {
            id: input.id,
            peer: input.peer,
            draft,
            kind: 'text',
            packet: null,
            createdAt: input.createdAt ?? Date.now(),
          },
          size: draft[0]!.bytes.length + 512,
          current: () => generation === this.authority.current(),
          diagnostic: privateSendContext(input.id),
        });
      },
      { privateSend: privateSendContext(input.id) },
    );
  }
  async composeAttachment(
    peer: string,
    selection: AttachmentSelection,
    caption: string,
  ): Promise<void> {
    await this.stageOrdinary({
      id: crypto.randomUUID(),
      peer,
      selection,
      text: caption,
      reply: null,
      viewOnce: false,
      createdAt: Date.now(),
    });
  }
  async stageSubmission(item: SubmissionItem): Promise<StagedMedia[]> {
    if (item.viewOnce) return this.queueViewOnce(item);
    return [
      await this.stageOrdinary({
        ...item,
        text: encodeDailyText({
          text: item.text,
          reply: item.reply,
          forwarded: false,
        }),
      }),
    ];
  }
  private async stageOrdinary(item: SubmissionItem): Promise<StagedMedia> {
    const { id, peer, selection } = item;
    if (!selection) throw new Error('Choose an attachment.');
    const generation = this.authority.current();
    const session = this.authority.session();
    if (!session) throw new WorkInterruption('session');
    return withDraftVault(
      this.access,
      session,
      async (a) => {
        this.authority.guard(generation);
        traceSend('submit', id);
        try {
          const content = await measureSend(
            'attachment-stage',
            () =>
              stageAttachment({
                account: a.session.accountId,
                id,
                selection,
                caption: item.text,
                signal: item.signal,
                maximum: chatFileLimit,
              }),
            id,
          );
          this.authority.guard(generation);
          const draft = [await sealLocal(a, id, JSON.stringify(content))];
          const value: OutboxEntry = {
            id,
            peer,
            draft,
            kind: 'attachment',
            packet: null,
            createdAt: item.createdAt,
          };
          await enqueueOutbox({
            scope: a.session.accountId,
            id,
            value,
            size: this.entrySize(value),
            current: () => generation === this.authority.current(),
            diagnostic: privateSendContext(id),
          });
          return { id, peer, content, createdAt: item.createdAt };
        } catch (error: unknown) {
          await forgetAttachment(a.session.accountId, id);
          throw error;
        }
      },
      { privateSend: privateSendContext(id) },
    );
  }
  async composeViewOnce(
    peer: string,
    text: string,
    selection: AttachmentSelection | null,
  ): Promise<void> {
    await this.queueViewOnce({
      id: crypto.randomUUID(),
      peer,
      text,
      selection,
      reply: null,
      viewOnce: true,
      createdAt: Date.now(),
    });
  }
  private async queueViewOnce(item: SubmissionItem): Promise<StagedMedia[]> {
    const session = this.authority.session();
    if (!session) throw new WorkInterruption('session');
    const generation = this.authority.current();
    const contents = await prepareViewOnceContents(
      item.text,
      item.selection,
      chatFileLimit,
      { id: item.id, signal: item.signal },
    );
    return withDraftVault(this.access, session, async (a) => {
      this.authority.guard(generation);
      const entries = await Promise.all(
        contents.map(async (content, index) => {
          const id = index === 0 ? item.id : crypto.randomUUID();
          traceSend('submit', id);
          const value: OutboxEntry = {
            id,
            peer: item.peer,
            kind: 'text',
            packet: null,
            draft: await measureSend(
              'draft-seal',
              () => sealViewOnceDraft(a, content, { id, signal: item.signal }),
              id,
            ),
            viewOnce: true,
            createdAt: item.createdAt + index,
          };
          return { id: value.id, value, size: this.entrySize(value) };
        }),
      );
      await enqueueOutboxBatch({
        scope: session.accountId,
        entries,
        current: () => generation === this.authority.current(),
      });
      return entries.map(({ id, value }) => ({
        id,
        peer: item.peer,
        createdAt: value.createdAt ?? item.createdAt,
        content: null,
      }));
    });
  }
  private entrySize(value: OutboxEntry): number {
    return (
      value.draft.reduce((total, part) => total + part.bytes.length + 128, 0) +
      (value.viewOncePayload?.bytes.length ?? 0) +
      (value.protectedOnce?.bytes.length ?? 0) +
      JSON.stringify(value.protectedOnce?.manifest ?? null).length +
      JSON.stringify(value.viewOncePayload?.header ?? null).length +
      new TextEncoder().encode(JSON.stringify(value.packet)).length +
      512
    );
  }
  private async sealDraft(
    a: VaultAuthority,
    id: string,
    text: string,
    kind: MessagePacket['kind'],
  ): Promise<LocalCipher[]> {
    if (kind === 'attachment') attachmentContent(JSON.parse(text) as unknown);
    if (kind !== 'profile') return [await sealLocal(a, id, text)];
    profileCard(JSON.parse(text) as unknown);
    return sealProfileChunks(a, text);
  }
  async shareProfile(peer: string, card: ProfileCard): Promise<void> {
    const session = this.authority.session(),
      generation = this.authority.current();
    if (!session) return;
    const serialized = encodeProfileCard(card),
      hash = await digest(
        this.protectedText ? canonical([2, serialized]) : serialized,
      ),
      name = `profile-sent:${peer}`;
    const sent = await localGet<string>(session.accountId, name);
    this.authority.guard(generation);
    if (sent === hash) return;
    const key = await digest(
      canonical([
        '0xdmme-profile-card',
        this.protectedText ? 2 : 1,
        session.accountId,
        peer,
        card.revision,
        card.name,
      ]),
    );
    const id = `${key.slice(0, 8)}-${key.slice(8, 12)}-4${key.slice(13, 16)}-8${key.slice(17, 20)}-${key.slice(20, 32)}`;
    await this.authority.loadPins();
    this.authority.guard(generation);
    const known = await this.access.withVault(false, (a) =>
      this.protectedText
        ? this.protectedText.acceptedProfile(
            a,
            peer,
            id,
            AbortSignal.timeout(45000),
          )
        : messageApi(a, 'profile-known', { id, peer }, () =>
            this.authority.guard(generation),
          ),
    );
    if (!known) {
      await this.compose(peer, serialized, 'profile', id);
      await this.sendPending();
    }
    await localPut(session.accountId, name, hash, 512);
  }

  async sendPending(
    options: VaultWorkOptions = {},
    yieldAfterMessage?: () => boolean,
  ): Promise<void> {
    const batchContext = options.privateSend ?? privateSendBatch();
    privateSendPoint(batchContext, 'outbox-dispatch');
    const pending = await measurePrivateSend(batchContext, 'pending-page', () =>
      this.pending(),
    );
    if (!pending.length) return;
    const generation = this.authority.current();
    this.authority.guard(generation);
    let attempt = 0;
    let diagnostic = batchContext;
    let work: VaultWorkOptions = options;
    await sendPinnedBatch({
      prepare: async () => {
        attempt++;
        diagnostic = batchContext ? { ...batchContext, attempt } : undefined;
        work = {
          ...options,
          privateSend: diagnostic,
          ownDirectory:
            attempt === 1
              ? this.authority.ownDirectory(pending.map((draft) => draft.peer))
              : 'fresh',
        };
        if (attempt > 1 || !this.authority.pinsLoaded(generation))
          await measurePrivateSend(diagnostic, 'pins-load', () =>
            this.authority.loadPins(work),
          );
        this.authority.guard(generation);
        return measurePrivateSend(diagnostic, 'preflight', () =>
          this.access.withVault(
            false,
            async (a) => {
              this.authority.guard(generation);
              const entries = await measurePrivateSend(
                diagnostic,
                'pending-page',
                () => outboxPage<OutboxEntry>(a.session.accountId),
              );
              linkPrivateBatch(
                diagnostic,
                entries.map(({ value }) => value.id),
              );

              return PinnedSendBatch.prepare({
                authority: a,
                entries,
                preparation: (peer) =>
                  measurePrivateSend(diagnostic, 'target-directory', () =>
                    this.authority.preparation(a, generation, peer, diagnostic),
                  ),
              });
            },
            work,
          ),
        );
      },
      preserve: () =>
        measurePrivateSend(diagnostic, 'pins-save', () =>
          this.authority.savePins({ ...work, ownDirectory: 'fresh' }),
        ),
      transmit: (batch) =>
        this.transmitBatch({
          batch,
          attempt,
          generation,
          options: work,
          yieldAfterMessage,
        }),
    });
  }
  private transmitBatch(input: OutboxTransmission): Promise<boolean> {
    const { batch, generation, options } = input;
    const diagnostic = options.privateSend;
    this.authority.guard(generation);
    return measurePrivateSend(diagnostic, 'transmit-admission', () =>
      this.access.withVault(
        false,
        async (a) => {
          this.authority.guard(generation);
          const current = batch.current(a);
          privateSendPoint(diagnostic, 'authority-compare', {
            sendOutcome: current ? 'current' : 'changed',
          });
          if (!current) return false;
          try {
            await this.transmitVerifiedPage(a, input);
            return true;
          } catch (error: unknown) {
            if (!refreshSendMaterial(error)) throw error;
            if (input.attempt >= 2) throw error;
            return false;
          }
        },
        options,
      ),
    );
  }
  private async transmitVerifiedPage(
    a: VaultAuthority,
    input: OutboxTransmission,
  ): Promise<void> {
    const { batch, generation } = input;
    const diagnostic = input.options.privateSend;
    const api = (op: string, d: Record<string, unknown>) =>
      messageApi(a, op, d, {
        guard: () => this.authority.guard(generation),
        privateSend: diagnostic,
      });
    const { own, machine } = await this.authority.encryption(a, generation, {
      diagnostic,
      recovery: batch.ownRecovery(),
    });
    try {
      const page = await measurePrivateSend(diagnostic, 'pending-page', () =>
        outboxPage<OutboxEntry>(a.session.accountId, batch.names),
      );
      await this.transmitOrderedDrafts({ a, own, machine, api }, input, page);
    } finally {
      machine.close();
    }
  }
  private async transmitOrderedDrafts(
    resources: Pick<SendContext, 'a' | 'own' | 'machine' | 'api'>,
    input: OutboxTransmission,
    page: readonly { name: string; value: OutboxEntry }[],
  ): Promise<void> {
    const { a, own, machine, api } = resources;
    const { generation, batch } = input;
    const diagnostic = input.options.privateSend;
    const earlier = page.map(({ value }) =>
      privateSendSpan(privateSendContext(value.id), 'scheduler-wait', {
        sendWait: 'earlier-draft',
      }),
    );
    try {
      for (const [index, { name, value }] of page.entries()) {
        earlier[index]?.();
        traceOutboxDispatch(value.id, diagnostic);
        const linked = privateSendContext(value.id);
        const context = linked ? { ...diagnostic, ...linked } : diagnostic;
        const message = (op: string, d: Record<string, unknown>) =>
          messageApi(a, op, d, {
            guard: () => this.authority.guard(generation),
            privateSend: context,
          });
        await this.sendVerified({
          a,
          api: context ? message : api,
          own,
          machine,
          generation,
          name,
          value,
          diagnostic: context,
          preparation: batch.preparation(name, value),
        });
        // This message is settled. Unvisited records stay durable and
        // enter a newly verified batch on the next foreground turn.
        if (input.yieldAfterMessage?.()) break;
      }
    } finally {
      for (const finish of earlier) finish?.();
    }
  }
  private async sendVerified(context: SendContext): Promise<void> {
    try {
      const value = context.value;
      if (this.protectedText) {
        if (value.packet && (await this.alreadyAccepted(context.api, value))) {
          await this.sendOne(context);
          return;
        }
        value.packet = null;
        await this.sendProtected(context, this.protectedText);
        return;
      }
      await this.sendOne(context);
    } catch (error: unknown) {
      if (refreshSendMaterial(error)) {
        this.authority.invalidate(context.value.peer);
        if (context.value.viewOncePayload) {
          await this.cancelViewOnceUpload(
            context.a,
            context.value,
            context.generation,
            false,
          );
          delete context.value.viewOncePayload;
          delete context.value.transferStarted;
        }
        context.value.packet = null;
        await localPut(
          context.a.session.accountId,
          context.name,
          context.value,
          this.entrySize(context.value),
        );
      }
      throw error;
    }
  }
  private async sendOne(context: SendContext): Promise<void> {
    const { a, api, generation, name, value } = context;
    const known = await measurePrivateSend(
      context.diagnostic,
      'accepted-check',
      () => this.alreadyAccepted(api, value),
    );
    privateSendPoint(context.diagnostic, 'accepted-check', {
      sendOutcome: known ? 'accepted' : 'not-accepted',
    });
    if (known) {
      privateSendPoint(context.diagnostic, 'device-keys', {
        sendOutcome: 'skipped',
      });
      this.notifyPublished(value, generation);
      await removeOutbox(a.session.accountId, name);
      await this.retainOutbox(a, value);
      return;
    }
    const history = context.preparation.history,
      last = history.at(-1);
    if (!last) throw new Error('Contact directory missing.');
    if (
      !value.packet ||
      value.packet.deviceId !== a.session.deviceId ||
      value.packet.senderDirectory !== a.directory ||
      value.packet.recipientRevision !== last.revision
    ) {
      value.packet = await measurePrivateSend(
        context.diagnostic,
        'packet-prepare',
        () => this.preparePacket(context),
      );
      await measureSend(
        'packet-save',
        () => localPut(a.session.accountId, name, value, this.entrySize(value)),
        value.id,
      );
    } else
      privateSendPoint(context.diagnostic, 'device-keys', {
        sendOutcome: 'skipped',
      });
    await this.transferOutbox(a, api, value);
    traceSend('transfer-complete', value.id);
    await measureSend(
      'server-publish',
      () => this.publishOutbox(api, value),
      value.id,
    );
    this.notifyPublished(value, generation);
    await this.retainOutbox(a, value);
    await removeOutbox(a.session.accountId, name);
  }

  private async sendProtected(
    context: SendContext,
    pilot: PilotText,
  ): Promise<void> {
    const { a, api, generation, name, value, preparation } = context;
    if (value.viewOnce) {
      await this.sendProtectedOnce(context, pilot);
      return;
    }
    const payload = (
      await Promise.all(value.draft.map((chunk) => openLocal(a, chunk)))
    ).join('');
    this.authority.guard(generation);
    await pilot.send({
      authority: a,
      peer: value.peer,
      peerHistory: preparation.history,
      id: value.id,
      ...(value.relation ? { relation: value.relation } : {}),
      ...(value.kind === 'attachment'
        ? {
            attachment: attachmentContent(JSON.parse(payload) as unknown),
            upload: (signal: AbortSignal) =>
              this.transferOutbox(
                a,
                async (operation, data) => {
                  signal.throwIfAborted();
                  const result = await api(operation, data);
                  signal.throwIfAborted();
                  return result;
                },
                value,
              ),
          }
        : value.kind === 'profile'
          ? { profile: payload, signal: AbortSignal.timeout(45000) }
          : { text: payload, signal: AbortSignal.timeout(45_000) }),
    });
    this.authority.guard(generation);
    await this.retainOutbox(a, value);
    this.notifyPublished(value, generation);
    await removeOutbox(a.session.accountId, name);
  }
  private async sendProtectedOnce(
    context: SendContext,
    pilot: PilotText,
  ): Promise<void> {
    const { a, api, generation, name, value, preparation } = context;
    if (value.viewOncePayload) {
      await this.cancelViewOnceUpload(a, value, generation, false);
      delete value.viewOncePayload;
      delete value.transferStarted;
    }
    await pilot.send({
      authority: a,
      peer: value.peer,
      peerHistory: preparation.history,
      id: value.id,
      signal: AbortSignal.timeout(45_000),
      once: {
        content: () => openViewOnceDraft(a, value.draft, { id: value.id }),
        ...(value.protectedOnce ? { previous: value.protectedOnce } : {}),
        api,
        save: async (payload) => {
          value.protectedOnce = payload;
          value.transferStarted = true;
          await localPut(
            a.session.accountId,
            name,
            value,
            this.entrySize(value),
          );
        },
      },
    });
    this.authority.guard(generation);
    this.notifyPublished(value, generation);
    await removeOutbox(a.session.accountId, name);
  }
  private async preparePacket(context: SendContext): Promise<MessagePacket> {
    const {
      a,
      api,
      own,
      machine,
      value,
      preparation: { history, recovery },
    } = context;
    const raw = recovery
      ? recovery.peer
      : await measureSend(
          'recovery',
          () => api('recovery-peer', { accountId: value.peer }),
          value.id,
        );
    if (raw === null)
      throw new Error(
        'Your contact must open the app to prepare recovery before the first message.',
      );
    const peer = recoveryKey(raw),
      event = history[peer.authorityRevision - 1];
    if (!event) throw new Error('Contact recovery does not match.');
    await verifyRecoveryKey(peer, event);
    let text: string;
    let reference: MessagePacket['viewOnce'];
    if (value.viewOnce) {
      const content = await measureSend(
        'draft-open',
        () => openViewOnceDraft(a, value.draft, { id: value.id }),
        value.id,
      );
      value.viewOncePayload ??= await measureSend(
        'payload-prepare',
        () =>
          prepareViewOnce({
            id: value.id,
            scope: 'private',
            sender: a.session.accountId,
            recipient: peer,
            content,
          }),
        value.id,
      );
      const descriptor = await measureSend(
        'descriptor',
        () => viewOnceDescriptor(value.viewOncePayload!, content),
        value.id,
      );
      text = descriptor.text;
      reference = descriptor.reference;
    } else
      text = (
        await Promise.all(value.draft.map((chunk) => openLocal(a, chunk)))
      ).join('');
    const packet = await machine.encrypt({
      authority: a,
      reused: context.preparation.reused === true,
      peerHistory: history,
      recovery: [own, peer],
      id: value.id,
      text,
      ...(reference ? { viewOnce: reference } : {}),
      kind: value.kind,
      ...(value.relation ? { relation: value.relation } : {}),
    });
    if (recovery)
      await this.authority.encrypted(a, {
        peer: value.peer,
        history,
        own,
        recipient: peer,
        retention: context.preparation.retention,
      });
    return packet;
  }
  private notifyPublished(value: OutboxEntry, generation: number): void {
    if (value.kind !== 'profile' && !value.relation)
      traceSend('accepted', value.id);
    if (
      generation === this.authority.current() &&
      (value.kind === 'text' || value.kind === 'attachment') &&
      !value.relation
    )
      this.published({ id: value.id, peer: value.peer });
  }
  private async retainOutbox(
    a: VaultAuthority,
    value: OutboxEntry,
  ): Promise<void> {
    if (value.kind === 'attachment')
      await retainAttachment(a.session.accountId, value.id);
  }
  private async transferOutbox(
    a: VaultAuthority,
    api: (op: string, d: Record<string, unknown>) => Promise<unknown>,
    value: OutboxEntry,
  ): Promise<void> {
    if (value.viewOncePayload) {
      value.transferStarted = true;
      await localPut(
        a.session.accountId,
        `outbox:${value.id}`,
        value,
        this.entrySize(value),
      );
      await measureSend(
        'upload',
        () => uploadViewOnce(value.viewOncePayload!, api),
        value.id,
      );
    }
    if (value.kind === 'attachment') {
      value.transferStarted = true;
      await localPut(
        a.session.accountId,
        `outbox:${value.id}`,
        value,
        value.draft.reduce((total, part) => total + part.bytes.length, 0) +
          JSON.stringify(value.packet).length +
          512,
      );
      const content = attachmentContent(
        JSON.parse(await openLocal(a, value.draft[0]!)) as unknown,
      );
      await uploadAttachments({
        account: a.session.accountId,
        message: value.id,
        peer: value.peer,
        content,
        api,
      });
    }
  }
  private async alreadyAccepted(
    api: (op: string, d: Record<string, unknown>) => Promise<unknown>,
    value: OutboxEntry,
  ): Promise<boolean> {
    if (
      value.kind === 'profile' &&
      (await api('profile-known', { id: value.id, peer: value.peer }))
    )
      return true;
    return (
      value.packet !== null &&
      Boolean(
        await api('accepted', {
          id: value.id,
          hash: await digest(JSON.stringify(value.packet)),
        }),
      )
    );
  }
  private async publishOutbox(
    api: (op: string, d: Record<string, unknown>) => Promise<unknown>,
    value: OutboxEntry,
  ): Promise<void> {
    try {
      await api('publish', { packet: value.packet });
    } catch (error: unknown) {
      if (
        !(error instanceof AccountError) ||
        error.status !== 409 ||
        value.kind !== 'profile' ||
        !(await api('profile-known', { id: value.id, peer: value.peer }))
      )
        throw error;
    }
  }
  async discard(id: string): Promise<void> {
    const generation = this.authority.current();
    await this.access.withVault(!networkAvailable(), async (a) => {
      const row = await localGet<OutboxEntry>(
        a.session.accountId,
        `outbox:${id}`,
      );
      if (!row) return;
      if (row.kind === 'attachment' && row.transferStarted && a.offline)
        throw new Error(
          "Reconnect to cancel this attachment's remote reservation.",
        );
      const accepted = await this.discardRemote(a, row, generation);
      await this.cancelViewOnceUpload(a, row, generation, accepted);
      if (row.kind === 'attachment') {
        if (!a.offline && !accepted)
          await this.cancelAttachmentUpload(a, row, generation);
        await forgetAttachment(a.session.accountId, id);
      }
      await removeOutbox(a.session.accountId, `outbox:${id}`);
    });
  }
  private async cancelAttachmentUpload(
    authority: VaultAuthority,
    row: OutboxEntry,
    generation: number,
  ): Promise<void> {
    const cancelUpload = () =>
      messageApi(authority, 'attachment-cancel', { message: row.id }, () =>
        this.authority.guard(generation),
      );
    if (this.protectedText && !row.viewOnce && !row.packet && !row.relation)
      await this.protectedText.discardAttachment({
        authority,
        peer: row.peer,
        id: row.id,
        cancelUpload,
      });
    else await cancelUpload();
  }
  private async cancelViewOnceUpload(
    a: VaultAuthority,
    row: OutboxEntry,
    generation: number,
    accepted: boolean,
  ): Promise<void> {
    if (row.protectedOnce && !accepted) {
      if (a.offline || !this.protectedText)
        throw new Error(
          'Reconnect to cancel the pending protected view-once upload.',
        );
      await this.protectedText.discardOnce({
        authority: a,
        peer: row.peer,
        id: row.id,
        payload: row.protectedOnce,
        api: (operation, data) =>
          messageApi(a, operation, data, () =>
            this.authority.guard(generation),
          ),
      });
    }
    if (row.viewOncePayload && row.transferStarted && !accepted) {
      if (a.offline)
        throw new Error('Reconnect to cancel the pending view-once upload.');
      const descriptor = await viewOnceDescriptor(
        row.viewOncePayload,
        await openViewOnceDraft(a, row.draft),
      );
      await messageApi(
        a,
        'view-once-cancel',
        {
          scope: 'private',
          peer: row.peer,
          id: row.id,
          hash: descriptor.reference.hash,
        },
        () => this.authority.guard(generation),
      );
    }
  }
  private async discardRemote(
    a: VaultAuthority,
    row: OutboxEntry,
    generation: number,
  ): Promise<boolean> {
    let accepted = false;
    if (row.packet) {
      if (a.offline)
        throw new Error(
          'Reconnect to confirm deletion of a send that may have been accepted.',
        );
      const hash = await digest(JSON.stringify(row.packet));
      accepted = Boolean(
        await messageApi(a, 'accepted', { id: row.id, hash }, () =>
          this.authority.guard(generation),
        ),
      );
      if (accepted)
        await messageApi(
          a,
          'delete',
          { id: row.id, hash, revision: a.events.length },
          () => this.authority.guard(generation),
        );
    }
    return accepted;
  }
  /** Reopen only ordinary own drafts after the selected history gate has opened.
   * Fresh authority and generation checks also cover local pending plaintext. */
  async pendingTexts(
    peer: string,
    ids: readonly string[],
  ): Promise<TextDraft[]> {
    const generation = this.authority.current();
    return this.access.withVault(!networkAvailable(), async (a) => {
      this.authority.guard(generation);
      const page = await outboxPage<OutboxEntry>(
        a.session.accountId,
        ids.map((id) => `outbox:${id}`),
      );
      const drafts: TextDraft[] = [];
      for (const { value } of page) {
        if (value.peer !== peer || value.kind !== 'text' || value.relation)
          continue;
        const text = value.viewOnce
          ? t('View-once message')
          : await openLocal(a, value.draft[0]!);
        this.authority.guard(generation);
        drafts.push({
          id: value.id,
          peer,
          text,
          ...(value.createdAt === undefined
            ? {}
            : { createdAt: value.createdAt }),
          ...(value.outboxOrder ? { order: value.outboxOrder } : {}),
        });
      }
      this.authority.guard(generation);
      return drafts;
    });
  }
  async pending(): Promise<{ id: string; peer: string; text?: boolean }[]> {
    const session = this.authority.session();
    if (!session) return [];
    return (
      await localPage<OutboxEntry>(session.accountId, 'outbox:', null)
    ).items.map((x) => ({
      id: x.value.id,
      peer: x.value.peer,
      text: x.value.kind === 'text' && !x.value.relation,
    }));
  }
}
