import { canonical, digest } from '../../shared/devices/index.ts';
import { viewOnceHeaderBody } from '../../shared/view-once/index.ts';
import type { ViewOnceApi } from '../view-once/index.ts';
import { AccountError } from '../../shared/account/index.ts';
import type { ProtectedDirectOncePayload } from '../openmls-pilot/index.ts';
import { readSocialDirectory } from './authority.ts';
import {
  traceSend,
  measureSend,
  traceHandleDelivery,
  startHandleSend,
  traceHandleSend,
  linkHandleSend,
} from '../chat-sync-diagnostics/index.ts';
import { object, uuid } from '../../shared/account/index.ts';
import { socialPacket } from '../../shared/social-dm/index.ts';
import type { MessagePacket } from '../../shared/messages/index.ts';
import type {
  VaultAccess,
  VaultAuthority,
  VaultLocator,
  VaultWorkOptions,
} from '../vault-authority/index.ts';
import type { TextDraft } from '../text-send/index.ts';
import {
  enqueueOutbox,
  enqueueOutboxBatch,
  outboxPage,
  removeOutbox,
  localPage,
  localGet,
  localDelete,
  localPut,
  openLocal,
  sealLocal,
} from '../message-storage/index.ts';
import type { LocalCipher } from '../message-storage/index.ts';
import type { SocialContext } from './crypto-context.ts';
import { transmitSocialText, sendPeer } from './text-transmission.ts';
import {
  prepareViewOnceContents,
  sealViewOnceDraft,
  openViewOnceDraft,
  prepareViewOnce,
  viewOnceDescriptor,
  uploadViewOnce,
} from '../view-once/index.ts';
import type { PreparedViewOnce } from '../view-once/index.ts';
import type { AttachmentSelection } from '../attachments/index.ts';
import { messageApi } from '../message-api/index.ts';
import { currentRecoveryKey } from '../message-recovery/index.ts';
import { t } from '../../shared/i18n/index.ts';

interface TextEntry {
  id: string;
  peer: string;
  draft: LocalCipher | LocalCipher[];
  viewOnce?: boolean;
  viewOncePayload?: PreparedViewOnce;
  protectedOnce?: ProtectedDirectOncePayload;
  packet: MessagePacket | null;
  createdAt: number;
  outboxOrder?: string;
  legacyName?: string;
}
export type PublicTextSendOptions = VaultWorkOptions & {
  published?: (draft: { id: string; peer: string }) => void;
};
type CryptoTurn = <T>(
  work: (context: SocialContext) => Promise<T>,
  options: VaultWorkOptions,
) => Promise<T>;

/** Owns durable public-DM text admission, FIFO, retry packets and bounded drain.
 * A distinct storage scope keeps its queue separate from private messages. */
export class SocialTextOutbox {
  private readonly access: VaultAccess;
  private readonly lifetime: {
    current: () => number;
    guard: (generation: number) => void;
    locator: () => VaultLocator;
  };
  private readonly crypto: CryptoTurn;
  private sending: Promise<{ more: boolean }> | null = null;
  constructor(input: {
    access: VaultAccess;
    lifetime: SocialTextOutbox['lifetime'];
    crypto: CryptoTurn;
  }) {
    this.access = input.access;
    this.lifetime = input.lifetime;
    this.crypto = input.crypto;
  }
  private scope(a: VaultAuthority): string {
    return `dm-text:${a.session.accountId}:${a.session.deviceId}`;
  }
  private local<T>(
    generation: number,
    work: (a: VaultAuthority) => Promise<T>,
  ): Promise<T> {
    this.lifetime.guard(generation);
    return this.access.withLocalVault(this.lifetime.locator(), (a) => {
      this.lifetime.guard(generation);
      return work(a);
    });
  }
  async queueText(input: TextDraft): Promise<void> {
    traceSend('submit', input.id);
    traceHandleDelivery(input.id, 'submit');
    if (
      !input.text.trim() ||
      new TextEncoder().encode(input.text).length > 3_000_000
    )
      throw new Error('Text empty or over the limit.');
    uuid(input.id);
    uuid(input.peer);
    const generation = this.lifetime.current();
    await this.local(generation, async (a) => {
      const value: TextEntry = {
        id: input.id,
        peer: input.peer,
        draft: await measureSend(
          'draft-seal',
          () => sealLocal(a, input.id, input.text),
          input.id,
        ),
        packet: null,
        createdAt: input.createdAt ?? Date.now(),
      };
      await measureSend(
        'draft-save',
        () => this.enqueue(a, value, generation),
        input.id,
      );
    });
  }
  async queueViewOnce(
    peer: string,
    text: string,
    selection: AttachmentSelection | null,
  ): Promise<void> {
    const generation = this.lifetime.current();
    const contents = await prepareViewOnceContents(text, selection, 3_000_000);
    uuid(peer);
    await this.local(generation, async (a) => {
      const entries = await Promise.all(
        contents.map(async (content) => {
          const id = crypto.randomUUID();
          traceSend('submit', id);
          const value: TextEntry = {
            id,
            peer,
            viewOnce: true,
            packet: null,
            draft: await measureSend(
              'draft-seal',
              () => sealViewOnceDraft(a, content),
              id,
            ),
            createdAt: Date.now(),
          };
          return { id: value.id, value, size: this.size(value) };
        }),
      );
      await enqueueOutboxBatch({
        scope: this.scope(a),
        entries,
        current: () => generation === this.lifetime.current(),
      });
    });
  }
  private chunks(value: TextEntry): LocalCipher[] {
    return Array.isArray(value.draft) ? value.draft : [value.draft];
  }
  private text(a: VaultAuthority, value: TextEntry): Promise<string> {
    return openLocal(a, this.chunks(value)[0]!);
  }
  private enqueue(
    a: VaultAuthority,
    value: TextEntry,
    generation: number,
  ): Promise<void> {
    return enqueueOutbox({
      scope: this.scope(a),
      id: value.id,
      value,
      size: this.size(value),
      current: () => generation === this.lifetime.current(),
    });
  }
  private size(value: TextEntry): number {
    return (
      this.chunks(value).reduce(
        (total, part) => total + part.bytes.length + 128,
        0,
      ) +
      (value.viewOncePayload?.bytes.length ?? 0) +
      (value.protectedOnce?.bytes.length ?? 0) +
      JSON.stringify(value.protectedOnce?.manifest ?? null).length +
      JSON.stringify(value.viewOncePayload?.header ?? null).length +
      new TextEncoder().encode(JSON.stringify(value.packet)).length +
      512
    );
  }
  private async adoptLegacy(
    a: VaultAuthority,
    generation: number,
  ): Promise<string[]> {
    const scope = `${a.session.accountId}:${a.session.deviceId}`;
    const page = await localPage<LocalCipher>(scope, 'dm-send:', null);
    const names: string[] = [];
    for (const { name, value } of page.items) {
      const held = object(JSON.parse(await openLocal(a, value)) as unknown);
      const packet = held['packet'] ? socialPacket(held['packet']) : null;
      const peer = uuid(name.slice('dm-send:'.length));
      const id = packet?.id ?? uuid(held['id']);
      if (
        (packet ? packet.recipient : held['peer']) !== peer ||
        typeof held['text'] !== 'string'
      )
        throw new Error('Invalid pending DM text.');
      const entry: TextEntry = {
        id,
        peer,
        draft: await sealLocal(a, id, held['text']),
        packet,
        createdAt: Date.now(),
        legacyName: name,
      };
      this.lifetime.guard(generation);
      await this.enqueue(a, entry, generation);
      names.push(`outbox:${id}`);
    }
    return names;
  }
  /** Older clients had no FIFO sequence. Drain their bounded ordered page
   * before new FIFO entries; keep the original ciphertext until acceptance. */
  private async pendingPage(a: VaultAuthority, generation: number) {
    const legacy = await this.adoptLegacy(a, generation);
    return outboxPage<TextEntry>(
      this.scope(a),
      legacy.length ? legacy : undefined,
    );
  }
  /** Ordinary FIFO rows are already encrypted. Inspecting them needs no key
   * import, checkpoint verification or second local authority turn. Legacy
   * conversion still opens its envelopes through the authorized local path. */
  private async pendingForSend(generation: number) {
    this.lifetime.guard(generation);
    const locator = this.lifetime.locator();
    const legacy = await localPage<LocalCipher>(
      `${locator.accountId}:${locator.deviceId}`,
      'dm-send:',
      null,
    );
    this.lifetime.guard(generation);
    if (legacy.items.length)
      return this.local(generation, (a) => this.pendingPage(a, generation));
    const page = await outboxPage<TextEntry>(
      `dm-text:${locator.accountId}:${locator.deviceId}`,
    );
    this.lifetime.guard(generation);
    return page;
  }
  private async forgetLegacy(
    a: VaultAuthority,
    entry: TextEntry,
    generation: number,
  ): Promise<void> {
    if (!entry.legacyName) return;
    if (entry.legacyName !== `dm-send:${entry.peer}`)
      throw new Error('Invalid pending DM text.');
    const scope = `${a.session.accountId}:${a.session.deviceId}`;
    const old = await localGet<LocalCipher>(scope, entry.legacyName);
    if (!old) return;
    const held = object(JSON.parse(await openLocal(a, old)) as unknown);
    this.lifetime.guard(generation);
    if (
      (held['packet'] ? socialPacket(held['packet']).id : uuid(held['id'])) ===
      entry.id
    )
      await localDelete(scope, entry.legacyName);
  }
  private async hasMore(a: VaultAuthority): Promise<boolean> {
    const legacy = await localPage<LocalCipher>(
      `${a.session.accountId}:${a.session.deviceId}`,
      'dm-send:',
      null,
    );
    return (
      legacy.items.length > 0 ||
      (await outboxPage<TextEntry>(this.scope(a))).length > 0
    );
  }
  async pendingTexts(peer: string): Promise<TextDraft[]> {
    const generation = this.lifetime.current();
    return this.local(generation, async (a) => {
      const page = await this.pendingPage(a, generation);
      this.lifetime.guard(generation);
      const result: TextDraft[] = [];
      for (const { value } of page) {
        if (value.peer !== peer) continue;
        const text = value.viewOnce
          ? t('View-once message')
          : await this.text(a, value);
        this.lifetime.guard(generation);
        result.push({
          id: value.id,
          peer: value.peer,
          text,
          createdAt: value.createdAt,
          ...(value.outboxOrder ? { order: value.outboxOrder } : {}),
        });
      }
      return result;
    });
  }
  sendPending(options: PublicTextSendOptions = {}): Promise<{ more: boolean }> {
    if (this.sending) return this.sending;
    const work = this.flush(options).finally(() => {
      if (this.sending === work) this.sending = null;
    });
    this.sending = work;
    return work;
  }
  private async flush(
    options: PublicTextSendOptions,
  ): Promise<{ more: boolean }> {
    const generation = this.lifetime.current();
    const handleSend = startHandleSend();
    const pending = await this.pendingForSend(generation);
    traceHandleSend(handleSend, 'outbox-ready');
    this.lifetime.guard(generation);
    if (!pending.length) return { more: false };
    for (const { value } of pending) linkHandleSend(handleSend, value.id);
    const transmit = async (context: SocialContext) => {
      const scope = this.scope(context.privateAuthority);
      for (const { name, value } of pending) {
        this.lifetime.guard(generation);
        let text: string;
        let reference: MessagePacket['viewOnce'];
        const viewOnceApi = (
          operation: string,
          data: Record<string, unknown>,
        ) =>
          messageApi(context.privateAuthority, operation, data, () =>
            this.lifetime.guard(generation),
          );
        if (value.viewOnce && context.protected) {
          await this.transmitProtectedOnce(context, {
            value,
            name,
            generation,
            api: viewOnceApi,
          });
          await this.completeEntry(context, {
            value,
            name,
            options,
            generation,
          });
          continue;
        }
        if (value.viewOnce) {
          const content = await measureSend(
            'draft-open',
            () =>
              openViewOnceDraft(context.privateAuthority, this.chunks(value), {
                id: value.id,
              }),
            value.id,
          );
          if (!value.viewOncePayload) {
            const peer = await sendPeer(context, value.peer);
            await currentRecoveryKey(
              peer.recovery,
              peer.directory.events,
              value.peer,
            );
            value.viewOncePayload = await measureSend(
              'payload-prepare',
              () =>
                prepareViewOnce({
                  id: value.id,
                  scope: 'public',
                  sender: context.authority.session.accountId,
                  recipient: peer.recovery,
                  content,
                }),
              value.id,
            );
          }
          const descriptor = await measureSend(
            'descriptor',
            () => viewOnceDescriptor(value.viewOncePayload!, content),
            value.id,
          );
          text = descriptor.text;
          reference = descriptor.reference;
        } else
          text = await measureSend(
            'draft-open',
            () => this.text(context.privateAuthority, value),
            value.id,
          );
        await transmitSocialText(context, {
          id: value.id,
          peer: value.peer,
          text,
          ...(reference ? { viewOnce: reference } : {}),
          ...(value.viewOncePayload
            ? {
                beforePublish: () =>
                  measureSend(
                    'upload',
                    () => uploadViewOnce(value.viewOncePayload!, viewOnceApi),
                    value.id,
                  ),
              }
            : {}),
          packet: value.packet,
          preserve: async (packet) => {
            this.lifetime.guard(generation);
            value.packet = packet;
            await localPut(scope, name, value, this.size(value));
          },
        });
        await this.completeEntry(context, { value, name, options, generation });
      }
      this.lifetime.guard(generation);
      const more = await this.hasMore(context.privateAuthority);
      this.lifetime.guard(generation);
      return { more };
    };
    return this.crypto(transmit, {
      ...options,
      ...(handleSend ? { handleSend } : {}),
    });
  }
  private async completeEntry(
    context: SocialContext,
    input: {
      value: TextEntry;
      name: string;
      options: PublicTextSendOptions;
      generation: number;
    },
  ) {
    const { value, name, options, generation } = input;
    this.lifetime.guard(generation);
    traceSend('accepted', value.id);
    traceHandleDelivery(value.id, 'accepted');
    options.published?.({ id: value.id, peer: value.peer });
    await removeOutbox(this.scope(context.privateAuthority), name);
    this.lifetime.guard(generation);
    await this.forgetLegacy(context.privateAuthority, value, generation);
  }
  private async transmitProtectedOnce(
    context: SocialContext,
    input: {
      value: TextEntry;
      name: string;
      generation: number;
      api: ViewOnceApi;
    },
  ) {
    const { value, name, generation, api } = input;
    if (
      value.packet &&
      (await context.api('accepted', {
        id: value.id,
        hash: await digest(canonical(value.packet)),
      }))
    )
      return;
    if (value.viewOncePayload) {
      const hash = await digest(
        viewOnceHeaderBody(value.viewOncePayload.header),
      );
      await api('view-once-cancel', {
        scope: 'public',
        peer: value.peer,
        id: value.id,
        hash,
      }).catch((error: unknown) => {
        if (
          !(error instanceof AccountError) ||
          ![404, 410].includes(error.status)
        )
          throw error;
      });
      delete value.viewOncePayload;
      value.packet = null;
      await localPut(
        this.scope(context.privateAuthority),
        name,
        value,
        this.size(value),
      );
    }
    const peer = await readSocialDirectory(context.api, value.peer);
    const service = context.protected!;
    await service.send({
      id: value.id,
      peer: value.peer,
      peerHistory: peer.events,
      once: {
        scope: 'public',
        api,
        content: () =>
          openViewOnceDraft(context.privateAuthority, this.chunks(value), {
            id: value.id,
          }),
        ...(value.protectedOnce ? { previous: value.protectedOnce } : {}),
        save: async (payload) => {
          this.lifetime.guard(generation);
          value.protectedOnce = payload;
          await localPut(
            this.scope(context.privateAuthority),
            name,
            value,
            this.size(value),
          );
        },
      },
    });
  }
}
