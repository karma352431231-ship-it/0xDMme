import { ProtectedStatusEncryption } from '../openmls-pilot/index.ts';
import type { PilotStatus } from '../openmls-pilot/index.ts';
import { AccountError, object, uuid } from '../../shared/account/index.ts';
import { fingerprint } from '../../shared/devices/index.ts';
import { integer } from '../../shared/vault/index.ts';
import { recoveryKey } from '../../shared/messages/index.ts';
import {
  statusAudiencePage,
  statusAudienceHead,
} from '../../shared/status/index.ts';
import type {
  StatusEnvelope,
  StatusPacket,
} from '../../shared/status/index.ts';
import { StatusEncryption } from '../status-crypto/index.ts';
import { readDirectories } from '../peer-identity/index.ts';
import type { PeerIdentity } from '../peer-identity/index.ts';
import type { VaultAuthority } from '../vault-authority/index.ts';
import type {
  AttachmentApi,
  AttachmentSelection,
} from '../attachments/index.ts';
import { sealStatusPhoto, uploadStatusPhoto } from './media.ts';
import type { StatusPhoto } from './media.ts';
interface PublicationInput {
  authority: VaultAuthority;
  identities: PeerIdentity;
  api: AttachmentApi;
}

function recipientsChanged(error: unknown): boolean {
  return error instanceof AccountError && error.code === 'stale-send-material';
}

/** Keep the existing request budget with device-rich protected recipient pages. */
function requestBatch(envelopes: readonly StatusEnvelope[]): StatusEnvelope[] {
  const batch: StatusEnvelope[] = [];
  let bytes = 1024;
  for (const envelope of envelopes) {
    const size = new TextEncoder().encode(JSON.stringify(envelope)).length + 1;
    if (bytes + size > 190000) break;
    batch.push(envelope);
    bytes += size;
  }
  if (!batch.length)
    throw new Error('Protected status recipient exceeds the request budget.');
  return batch;
}

/** A repeatable in-memory draft retains the exact signed pages through network retries. */
export class StatusPublication {
  readonly id = crypto.randomUUID();
  private readonly excluded: ReadonlySet<string>;
  private encryption: StatusEncryption | ProtectedStatusEncryption | null =
    null;
  private photo: StatusPhoto | null = null;
  private after: string | null = null;
  private head: string | null = null;
  private page = 0;
  private ownSaved = false;
  private audienceComplete = false;
  private pending: {
    after: string | null;
    envelopes: StatusEnvelope[];
  } | null = null;
  private packet: StatusPacket | null = null;
  private constructor(excluded: ReadonlySet<string>) {
    this.excluded = new Set(excluded);
  }
  static async create(input: {
    authority: VaultAuthority;
    text: string;
    selection: AttachmentSelection | null;
    excluded: ReadonlySet<string>;
    pilot?: PilotStatus;
  }): Promise<StatusPublication> {
    const draft = new StatusPublication(input.excluded);
    if (input.selection)
      draft.photo = await sealStatusPhoto(input.selection, input.text);
    const material = {
      authority: input.authority,
      id: draft.id,
      kind: draft.photo ? ('photo' as const) : ('text' as const),
      text: draft.photo ? JSON.stringify(draft.photo.content) : input.text,
    };
    draft.encryption = input.pilot
      ? await input.pilot.create(material)
      : await StatusEncryption.create(material);
    return draft;
  }
  async publish(input: PublicationInput): Promise<void> {
    const saved = object(
      await input.api('status-begin', {
        id: this.id,
        ...(this.encryption instanceof ProtectedStatusEncryption
          ? { protected: true }
          : {}),
      }),
    );
    if (!['draft', 'published'].includes(String(saved['state'])))
      throw new Error('Publication ended or removed.');
    if (!this.encryption) throw new Error('Status draft ended.');
    if (!this.ownSaved) await this.saveOwn(input);
    while (!this.audienceComplete) await this.saveContacts(input);
    await this.sealPublication(input);
    const result = object(
      await input.api('status-publish', { packet: this.packet }),
    );
    if (result['status'] !== 'published')
      throw new Error('Publication not confirmed.');
  }
  private async sealPublication(input: {
    authority: VaultAuthority;
    api: AttachmentApi;
  }): Promise<void> {
    if (this.packet) return;
    if (!this.encryption) throw new Error('Publication ended.');
    if (this.photo) await uploadStatusPhoto(this.id, this.photo, input.api);
    const ready = object(await input.api('status-ready', { id: this.id }));
    if (!this.head || ready['head'] !== this.head)
      throw new Error('Publication audience does not match.');
    this.packet = await this.encryption.publish({
      authority: input.authority,
      publishedAt: integer(ready['publishedAt'], Number.MAX_SAFE_INTEGER),
      audienceHead: this.head,
    });
  }
  private async envelopes(
    input: PublicationInput,
    accounts: string[],
  ): Promise<StatusEnvelope[]> {
    const histories = await readDirectories({
      accounts,
      identities: input.identities,
      load: (requests) =>
        input.api('status-recipient-directory', {
          id: this.id,
          accounts: requests,
        }),
    });
    const envelopes: StatusEnvelope[] = [];
    if (!this.encryption) throw new Error('Publication ended.');
    for (const account of accounts) {
      const data = histories.get(account);
      if (!data?.recovery)
        throw new Error(
          'A contact still needs to open Conversations to prepare their account.',
        );
      const authority = { authority: input.authority, history: data.events };
      envelopes.push(
        this.encryption instanceof ProtectedStatusEncryption
          ? await this.encryption.recipient({
              ...authority,
              material: data.recovery,
            })
          : await this.encryption.recipient({
              ...authority,
              recovery: recoveryKey(data.recovery),
            }),
      );
    }
    return envelopes;
  }
  private async append(
    api: AttachmentApi,
    envelopes: StatusEnvelope[],
  ): Promise<void> {
    const head = await statusAudienceHead(this.head, envelopes);
    const result = object(
      await api('status-recipients', {
        id: this.id,
        page: this.page + 1,
        previous: this.head,
        envelopes,
      }),
    );
    if (fingerprint(result['head']) !== head)
      throw new Error('Publication capsules do not match.');
    this.head = head;
    this.page++;
  }
  private async saveOwn(input: PublicationInput): Promise<void> {
    this.pending ??= {
      after: null,
      envelopes: await this.envelopes(input, [
        input.authority.session.accountId,
      ]),
    };
    await this.sendPending(input);
    this.pending = null;
    this.ownSaved = true;
  }
  private async saveContacts(input: PublicationInput): Promise<void> {
    if (!this.pending) {
      const data = object(
        await input.api('status-contacts', { id: this.id, after: this.after }),
      );
      if (!Array.isArray(data['accounts']))
        throw new Error('Invalid audience.');
      const accounts = statusAudiencePage({
        contacts: data['accounts'].map(uuid),
        excluded: this.excluded,
        author: input.authority.session.accountId,
      });
      this.pending = {
        after: data['next'] === null ? null : uuid(data['next']),
        envelopes: accounts.length ? await this.envelopes(input, accounts) : [],
      };
    }
    await this.sendPending(input);
    this.after = this.pending.after;
    this.audienceComplete = this.after === null;
    this.pending = null;
  }
  private async sendPending(input: PublicationInput): Promise<void> {
    const pending = this.pending;
    if (!pending) throw new Error('Missing publication audience page.');
    let refreshed = false;
    while (pending.envelopes.length) {
      const batch = requestBatch(pending.envelopes);
      try {
        await this.append(input.api, batch);
      } catch (error) {
        if (refreshed || !recipientsChanged(error)) throw error;
        // A device became ready or left meanwhile. The page was not accepted,
        // so its people are sealed again; the pages already saved stay.
        refreshed = true;
        pending.envelopes = await this.envelopes(
          input,
          pending.envelopes.map(({ recipient }) => recipient.accountId),
        );
        continue;
      }
      pending.envelopes.splice(0, batch.length);
    }
  }
  close(): void {
    this.encryption?.close();
    this.encryption = null;
    for (const file of this.photo?.files ?? []) file.bytes.fill(0);
    this.photo = null;
    this.pending = null;
    this.packet = null;
  }
}
