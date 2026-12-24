import { object, uuid } from '../../shared/account/index.ts';
import { personalRemoval, verifyRemoval } from '../../shared/backups/index.ts';
import type {
  BackupTarget,
  PersonalRemoval,
} from '../../shared/backups/index.ts';
import type { VaultAuthority } from '../vault-authority/index.ts';
import { forgetCachedBlock } from '../vault-storage/index.ts';
import { forgetDmRecord } from '../local-history/index.ts';
import { forgetAttachment } from '../attachments/index.ts';
import {
  localDelete,
  localGet,
  localPage,
  localPut,
  openLocal,
  removeOutbox,
} from '../message-storage/index.ts';
import type { LocalCipher } from '../message-storage/index.ts';
import { messageApi } from '../message-api/index.ts';
export class RemovalIndex {
  private readonly rows = new Map<string, PersonalRemoval>();
  private localAfter: string | null = null;
  private after = 0;
  private localComplete = false;
  get cursor(): number {
    return this.after;
  }
  reset(): void {
    this.rows.clear();
    this.localAfter = null;
    this.after = 0;
    this.localComplete = false;
  }
  has(kind: BackupTarget['kind'], id: string): boolean {
    return this.rows.has(`${kind}:${id}`);
  }
  async load(a: VaultAuthority, guard: () => void): Promise<void> {
    await this.loadLocal(a);
    if (a.offline) return;
    for (let round = 0; round < 8; round++) {
      guard();
      const page = object(
        await messageApi(a, 'personal-page', { after: this.after }, guard),
      );
      await this.acceptPage(a, page);
      if (page['next'] === null) return;
      if (page['next'] !== this.after)
        throw new Error('Removal pagination does not match.');
    }
    throw new Error(
      'Continue syncing personal removals before opening content.',
    );
  }
  private async loadLocal(a: VaultAuthority): Promise<void> {
    const scope = `removals:${a.session.accountId}`;
    for (let round = 0; !this.localComplete && round < 8; round++) {
      const page = await localPage<PersonalRemoval>(
        scope,
        'removal:',
        this.localAfter,
      );
      for (const { value } of page.items)
        await this.accept(a, personalRemoval(value));
      this.localAfter = page.next;
      if (page.next === null) this.localComplete = true;
    }
    if (!this.localComplete)
      throw new Error('Continue loading personal removals.');
  }
  private async acceptPage(
    a: VaultAuthority,
    page: Record<string, unknown>,
  ): Promise<void> {
    if (!Array.isArray(page['items']) || page['items'].length > 16)
      throw new Error('Invalid removals page.');
    for (const raw of page['items']) {
      const row = personalRemoval(raw);
      if (row.sequence <= this.after) throw new Error('Invalid removal order.');
      await verifyRemoval(a.session.accountId, row, a.events);
      await localPut(
        `removals:${a.session.accountId}`,
        `removal:${row.sequence.toString().padStart(16, '0')}`,
        row,
        JSON.stringify(row).length + 128,
      );
      await this.accept(a, row);
      this.after = row.sequence;
    }
  }
  private async accept(a: VaultAuthority, row: PersonalRemoval): Promise<void> {
    await verifyRemoval(a.session.accountId, row, a.events);
    await purgeRemoved(a, row);
    this.rows.set(`${row.kind}:${row.id}`, row);
  }
}
export async function cleanPersonal(
  a: VaultAuthority,
  items: BackupTarget[],
  backup: string,
  guard: () => void,
): Promise<{ used: number; released: number }> {
  let used = 0,
    released = 0;
  for (let start = 0; start < items.length; start += 8) {
    const data = object(
      await messageApi(
        a,
        'personal-clean',
        {
          items: items.slice(start, start + 8),
          backup,
          revision: a.events.length,
        },
        guard,
      ),
    );
    if (
      data['status'] !== 'cleaned' ||
      typeof data['used'] !== 'number' ||
      typeof data['released'] !== 'number'
    )
      throw new Error(
        'Invalid cleanup confirmation. Check the state before retrying.',
      );
    await saveReceipts(a, data['items'], items.slice(start, start + 8));
    used = data['used'];
    released += data['released'];
  }
  return { used, released };
}

async function purgeRemoved(
  a: VaultAuthority,
  row: BackupTarget,
): Promise<void> {
  const account = a.session.accountId;
  if (row.kind === 'dm-message') {
    await forgetDmRecord(account, row.id);
    await forgetAttachment(`dm-media:${account}`, row.id);
    await purgeDmOutbox(a, row.id);
    return;
  }
  if (row.kind === 'vault') {
    await forgetCachedBlock(account, row.id);
    return;
  }
  for (const prefix of ['cache', 'profile', 'outbox', 'search'])
    await localDelete(account, `${prefix}:${row.id}`);
  await forgetAttachment(account, row.id);
}

/** A verified personal deletion also retires its durable retry/FIFO metadata. */
async function purgeDmOutbox(a: VaultAuthority, id: string): Promise<void> {
  const deviceScope = `${a.session.accountId}:${a.session.deviceId}`;
  const textScope = `dm-text:${deviceScope}`;
  const name = `outbox:${id}`;
  const entry = await localGet<{ legacyName?: unknown }>(textScope, name);
  if (typeof entry?.legacyName === 'string')
    await purgeLegacyDmDraft(a, {
      scope: deviceScope,
      name: entry.legacyName,
      id,
    });
  await removeOutbox(textScope, name);
}

/** A retained legacy draft can share a peer key with a newer message. Only the
 * authenticated capsule's original packet ID permits removing that old key. */
async function purgeLegacyDmDraft(
  a: VaultAuthority,
  input: { scope: string; name: string; id: string },
): Promise<void> {
  if (!input.name.startsWith('dm-send:'))
    throw new Error('Invalid retained DM draft key.');
  uuid(input.name.slice('dm-send:'.length));
  const cipher = await localGet<LocalCipher>(input.scope, input.name);
  if (!cipher) return;
  const held = object(JSON.parse(await openLocal(a, cipher)) as unknown);
  const packet = held['packet'] ? object(held['packet']) : held;
  if (packet['id'] === input.id) await localDelete(input.scope, input.name);
}

async function saveReceipts(
  a: VaultAuthority,
  input: unknown,
  items: BackupTarget[],
): Promise<void> {
  if (!Array.isArray(input) || input.length !== items.length)
    throw new Error(
      'Cleanup receipts incomplete. Check the state before continuing.',
    );
  const seen = new Set<string>();
  for (const raw of input) {
    const row = personalRemoval(raw);
    const id = `${row.kind}:${row.id}`;
    if (seen.has(id)) throw new Error('Duplicate receipt.');
    seen.add(id);
    if (
      !items.some(
        (i) => i.kind === row.kind && i.id === row.id && i.hash === row.hash,
      )
    )
      throw new Error('Receipt does not match.');
    await verifyRemoval(a.session.accountId, row, a.events);
    await localPut(
      `removals:${a.session.accountId}`,
      `removal:${row.sequence.toString().padStart(16, '0')}`,
      row,
      JSON.stringify(row).length + 128,
    );
    await purgeRemoved(a, row);
  }
}
