import { protectedBackupItem } from '../../shared/openmls-pilot/backup.ts';
import {
  cancelProtectedDirectOnce,
  openProtectedDirectOnce,
} from './direct-view-once.ts';
import type {
  DirectOnceOpen,
  ProtectedDirectOncePayload,
} from './direct-view-once.ts';
import type { ViewOnceApi } from '../view-once/index.ts';
import { object } from '../../shared/account/index.ts';
import { messageBody } from '../../shared/messages/index.ts';
import type {
  SigningAuthority,
  VaultAuthority,
} from '../vault-authority/index.ts';
import { activateConversationDevice } from './conversation-authority.ts';
import type { ConversationPort } from './conversation-authority.ts';
import { readConversationText } from './conversation-read.ts';
import { ProtectedCopyBehind } from './kept-rows.ts';
import type { ReadConversationText } from './conversation-read.ts';
import {
  discardConversationAttachment,
  sendConversationMessage,
} from './conversation-send.ts';
import type { ConversationMessage } from './conversation-send.ts';
import { latestMessages } from './latest-messages.ts';
import type { LatestMessage } from './latest-messages.ts';
import { RecoveryRequirement } from './recovery-requirement.ts';

/** Owns runtime activation and the protected conversation operations. */
export class PilotConversations {
  private preparation: {
    key: string;
    work: Promise<void>;
    validUntil: number;
  } | null = null;
  private lifecycle = new AbortController();
  private readonly port: ConversationPort;

  /** Forks act for the same device, so they share the answer they received. */
  readonly recovery: RecoveryRequirement;
  private readonly forked: boolean;

  constructor(port: ConversationPort, shared?: RecoveryRequirement) {
    this.port = port;
    this.recovery = shared ?? new RecoveryRequirement();
    this.forked = shared !== undefined;
  }

  /** Starts loading the protected runtime while the rest of the app starts,
   * instead of when the first protected read needs it. */
  preload(): void {
    void this.port.runtime().catch(() => {
      // The runtime forgets a failed load; the first read loads it again and
      // reports the failure there.
    });
  }

  /** Which kept rows the account still shows. This opens nothing, so it needs
   * neither the runtime nor the account turn and can run during startup. */
  async presentRows(
    authority: SigningAuthority,
    rows: readonly string[],
    signal: AbortSignal,
  ): Promise<Set<string>> {
    const current = AbortSignal.any([signal, this.lifecycle.signal]);
    const payload = {
      operation: 'protected-kept',
      directory: authority.directory,
      rows,
    };
    const { present } = object(
      await this.port.request(authority, payload, current),
    );
    const asked = new Set(rows);
    if (
      !Array.isArray(present) ||
      !present.every((id) => typeof id === 'string' && asked.has(id))
    )
      throw new Error('Invalid protected rows.');
    return new Set(present as string[]);
  }

  fork(): PilotConversations {
    return new PilotConversations(this.port, this.recovery);
  }

  clear(): void {
    this.lifecycle.abort();
    this.lifecycle = new AbortController();
    this.preparation = null;
    if (!this.forked) this.recovery.clear();
  }

  async activate(
    authority: VaultAuthority,
    signal: AbortSignal,
  ): Promise<void> {
    const { accountId, deviceId } = authority.session;
    const key = `${accountId}/${deviceId}/${authority.directory}`;
    if (
      this.preparation?.key === key &&
      Date.now() < this.preparation.validUntil
    )
      return this.preparation.work;
    this.recovery.assertOpen(key);
    const current = AbortSignal.any([signal, this.lifecycle.signal]);
    const work = this.port
      .runtime()
      .then((runtime) =>
        activateConversationDevice({
          runtime,
          port: this.port,
          authority,
          signal: current,
        }),
      )
      .then(() => {
        if (this.preparation?.work === work)
          this.preparation.validUntil = Date.now() + 30_000;
        this.recovery.accepted();
      })
      .catch((error: unknown) => {
        if (this.preparation?.work === work) this.preparation = null;
        throw current.aborted ? error : this.recovery.refused(key, error);
      });
    this.preparation = { key, work, validUntil: Infinity };
    return work;
  }

  async read(input: ReadConversationText) {
    const signal = AbortSignal.any([input.signal, this.lifecycle.signal]);
    await this.activate(input.authority, signal);
    try {
      return await readConversationText(this.port, { ...input, signal });
    } catch (error) {
      // A kept copy that cannot stand in for its rows is set aside, once.
      if (!input.kept || !(error instanceof ProtectedCopyBehind)) throw error;
      const whole: ReadConversationText = { ...input, signal };
      delete whole.kept;
      return readConversationText(this.port, whole);
    }
  }

  /** Names the newest message of each conversation, without its content. */
  async latest(
    authority: VaultAuthority,
    peers: readonly string[],
    signal: AbortSignal,
  ): Promise<LatestMessage[]> {
    const current = AbortSignal.any([signal, this.lifecycle.signal]);
    await this.activate(authority, current);
    const payload = {
      operation: 'protected-latest',
      directory: authority.directory,
      peers,
    };
    return latestMessages(await this.port.request(authority, payload, current));
  }

  async acceptedProfile(
    authority: VaultAuthority,
    peer: string,
    id: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    await this.activate(authority, signal);
    const result = object(
      await this.port.request(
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
    return result['hash'] !== null;
  }
  async backupPage(
    authority: VaultAuthority,
    after: string,
    signal: AbortSignal,
  ) {
    await this.activate(authority, signal);
    const value = object(
      await this.port.request(
        authority,
        {
          operation: 'protected-backup-page',
          directory: authority.directory,
          after,
        },
        signal,
      ),
    );
    if (!Array.isArray(value['items']) || value['items'].length > 16)
      throw new Error('Invalid protected backup page.');
    const next = value['next'];
    if (
      next !== null &&
      (typeof next !== 'string' ||
        !/^\d{1,16}$/u.test(next) ||
        BigInt(next) <= BigInt(after))
    )
      throw new Error('Invalid protected backup cursor.');
    return {
      items: value['items'].map(protectedBackupItem),
      next,
    };
  }

  async send(
    input: ConversationMessage & { signal?: AbortSignal },
  ): Promise<void> {
    const signal = input.signal
      ? AbortSignal.any([input.signal, this.lifecycle.signal])
      : this.lifecycle.signal;
    await this.activate(input.authority, signal);
    await sendConversationMessage(this.port, { ...input, signal });
  }

  discardAttachment(input: {
    authority: VaultAuthority;
    peer: string;
    id: string;
    cancelUpload: () => Promise<unknown>;
  }): Promise<void> {
    return discardConversationAttachment(this.port, {
      ...input,
      signal: this.lifecycle.signal,
      removeAccepted: (hash) =>
        this.remove(input.authority, { id: input.id, hash }),
    });
  }

  async openOnce(input: Omit<DirectOnceOpen, 'runtime'>) {
    return openProtectedDirectOnce({
      ...input,
      runtime: await this.port.runtime(),
    });
  }

  discardOnce(input: {
    authority: VaultAuthority;
    peer: string;
    id: string;
    payload: ProtectedDirectOncePayload;
    api: ViewOnceApi;
  }): Promise<void> {
    return this.discardAttachment({
      ...input,
      cancelUpload: () => cancelProtectedDirectOnce(input.payload, input.api),
    });
  }

  async media(input: {
    authority: VaultAuthority;
    message: string;
    id: string;
    index?: number;
    signal: AbortSignal;
  }): Promise<unknown> {
    const { authority, message, id, index } = input;
    const signal = AbortSignal.any([input.signal, this.lifecycle.signal]);
    const result = await this.port.request(
      authority,
      {
        operation:
          index === undefined
            ? 'protected-media-confirm'
            : 'protected-media-part',
        directory: authority.directory,
        message,
        id,
        ...(index === undefined ? {} : { index }),
      },
      signal,
    );
    signal.throwIfAborted();
    if (index === undefined && object(result)['status'] !== 'readable')
      throw new Error('Protected attachment access was not confirmed.');
    return result;
  }

  async remove(
    authority: VaultAuthority,
    target: { id: string; hash: string },
  ): Promise<void> {
    const signal = this.lifecycle.signal;
    const operation = 'delete-protected';
    const { accountId, deviceId } = authority.session;
    const proof = {
      deviceId,
      directory: authority.directory,
      payload: { ...target, revision: authority.events.length },
    };
    const signature = await authority.sign(
      messageBody(accountId, deviceId, operation, proof),
    );
    signal.throwIfAborted();
    const response = object(
      await this.port.request(
        authority,
        { operation, proof: { ...proof, signature } },
        signal,
      ),
    );
    if (response['status'] !== 'saved')
      throw new Error('Protected message removal was not confirmed.');
  }
}
