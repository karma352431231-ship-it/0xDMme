import { decodeDailyText } from '../../shared/daily/index.ts';
import type {
  ProtectedPage,
  ProtectedTextView,
} from '../openmls-pilot/index.ts';
import { readReopen, writeReopen } from '../reopen-cache/index.ts';
import type { VaultAuthority } from '../vault-authority/index.ts';

/** One verified latest page of a protected conversation and the server's
 * fingerprint of the rows it holds. */
export interface KeptProtectedPage {
  items: ProtectedTextView[];
  next: string | null;
  head: string;
}

// One page holds 16 messages, each with at most five kinds of later change.
const maximumItems = 16 * 6;

function location(authority: VaultAuthority, peer: string) {
  return {
    scope: authority.session.accountId,
    name: `reopen:protected:${peer}`,
    binding: peer,
  };
}

/** Owns the copies this session keeps, and skips rewriting one whose rows the
 * server has not changed since it was last kept. */
export class ProtectedPageCopies {
  private readonly kept = new Map<string, string>();

  load(
    authority: VaultAuthority,
    peer: string,
  ): Promise<KeptProtectedPage | null> {
    return loadProtectedPage(authority, peer);
  }

  async save(
    authority: VaultAuthority,
    peer: string,
    page: ProtectedPage,
  ): Promise<void> {
    const key = copyKey(authority, peer);
    if (!page.head || this.kept.get(key) === page.head) return;
    if (!(await saveProtectedPage(authority, peer, page))) return;
    this.kept.delete(key);
    this.kept.set(key, page.head);
    if (this.kept.size > keptHeads)
      this.kept.delete(this.kept.keys().next().value!);
  }
}

const keptHeads = 64;

function copyKey(authority: VaultAuthority, peer: string): string {
  const { accountId, deviceId } = authority.session;
  return JSON.stringify([accountId, deviceId, authority.directory, peer]);
}

/** The copy kept on this device, encrypted with the account's vault key. It is
 * only a candidate: the caller shows it after the server names the same head. */
export async function loadProtectedPage(
  authority: VaultAuthority,
  peer: string,
): Promise<KeptProtectedPage | null> {
  const value = await readReopen<unknown>(authority, location(authority, peer));
  return keptPage(value, peer);
}

/** Keeps a verified latest page. A view-once message is never kept, as for
 * ordinary conversations; nor is a page without the server's head. */
export async function saveProtectedPage(
  authority: VaultAuthority,
  peer: string,
  page: ProtectedPage,
): Promise<boolean> {
  const { head } = page;
  if (
    !head ||
    page.items.length > maximumItems ||
    page.items.some((item) => item.peer !== peer || viewOnce(item))
  )
    return false;
  const kept: KeptProtectedPage = { items: page.items, next: page.next, head };
  return writeReopen(authority, location(authority, peer), kept);
}

function viewOnce(item: ProtectedTextView): boolean {
  if (item.kind !== 'text') return false;
  try {
    return !!decodeDailyText(item.text).viewOnce;
  } catch {
    return true;
  }
}

function keptPage(value: unknown, peer: string): KeptProtectedPage | null {
  if (typeof value !== 'object' || value === null) return null;
  const { items, next, head } = value as Partial<KeptProtectedPage>;
  if (
    !keptPosition(head, next) ||
    !Array.isArray(items) ||
    items.length > maximumItems ||
    !items.every((item) => keptItem(item, peer))
  )
    return null;
  return { items, next: next!, head: head! };
}

function keptPosition(head: unknown, next: unknown): boolean {
  if (typeof head !== 'string' || !/^[a-f0-9]{64}$/u.test(head)) return false;
  return (
    next === null || (typeof next === 'string' && /^\d{1,19}$/u.test(next))
  );
}

const keptFields = {
  id: 'string',
  text: 'string',
  hash: 'string',
  author: 'string',
  own: 'boolean',
  received: 'boolean',
} as const;

function keptItem(value: unknown, peer: string): value is ProtectedTextView {
  if (typeof value !== 'object' || value === null) return false;
  const item = value as Record<string, unknown>;
  return (
    item['peer'] === peer &&
    ['text', 'attachment', 'profile'].includes(item['kind'] as string) &&
    Object.entries(keptFields).every(
      ([name, type]) => typeof item[name] === type,
    ) &&
    Number.isSafeInteger(item['sentAt']) &&
    Number.isSafeInteger(item['sequence'])
  );
}
