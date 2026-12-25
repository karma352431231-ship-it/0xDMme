import { decodeDailyText } from '../../shared/daily/index.ts';
import type {
  ProtectedPage,
  ProtectedTextView,
} from '../openmls-pilot/index.ts';
import { readReopen, writeReopen } from '../reopen-cache/index.ts';
import type { VaultAuthority } from '../vault-authority/index.ts';

/** One verified latest page of a protected conversation, as this device
 * opened it. Its rows are the base of the next read: the server answers those
 * still on the page without their copies. */
export interface KeptProtectedPage {
  items: ProtectedTextView[];
  next: string | null;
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

interface HeldPage {
  page: KeptProtectedPage;
  mark: string;
}

/** Owns the copies this session keeps: the latest page of the conversations
 * read recently stays in memory, so reading again asks only for what changed,
 * and a page whose rows and marks did not change is not written again. */
export class ProtectedPageCopies {
  private readonly held = new Map<string, HeldPage>();

  async load(
    authority: VaultAuthority,
    peer: string,
  ): Promise<KeptProtectedPage | null> {
    const held = this.held.get(copyKey(authority, peer));
    return held?.page ?? loadProtectedPage(authority, peer);
  }

  async save(
    authority: VaultAuthority,
    peer: string,
    page: ProtectedPage,
  ): Promise<void> {
    const key = copyKey(authority, peer);
    const mark = pageMark(page);
    if (this.held.get(key)?.mark === mark) return;
    this.held.delete(key);
    if (!(await saveProtectedPage(authority, peer, page))) return;
    this.held.set(key, { page: { items: page.items, next: page.next }, mark });
    if (this.held.size > heldPages)
      this.held.delete(this.held.keys().next().value!);
  }
}

const heldPages = 16;

function copyKey(authority: VaultAuthority, peer: string): string {
  const { accountId, deviceId } = authority.session;
  return JSON.stringify([accountId, deviceId, authority.directory, peer]);
}

/** Which rows a page holds, and their delivery marks. */
function pageMark(page: ProtectedPage): string {
  return JSON.stringify([
    page.items.map(({ id, hash, received }) => [id, hash, received]),
    page.next,
  ]);
}

/** The copy kept on this device, encrypted with the account's vault key. */
export async function loadProtectedPage(
  authority: VaultAuthority,
  peer: string,
): Promise<KeptProtectedPage | null> {
  const value = await readReopen<unknown>(authority, location(authority, peer));
  return keptPage(value, peer);
}

/** Keeps a verified latest page. A view-once message is never kept, as for
 * ordinary conversations. */
export async function saveProtectedPage(
  authority: VaultAuthority,
  peer: string,
  page: ProtectedPage,
): Promise<boolean> {
  if (
    page.items.length > maximumItems ||
    page.items.some((item) => item.peer !== peer || viewOnce(item))
  )
    return false;
  const kept: KeptProtectedPage = { items: page.items, next: page.next };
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
  const { items, next } = value as Partial<KeptProtectedPage>;
  if (
    !keptCursor(next) ||
    !Array.isArray(items) ||
    items.length > maximumItems ||
    !items.every((item) => keptItem(item, peer))
  )
    return null;
  return { items, next: next ?? null };
}

function keptCursor(next: unknown): boolean {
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
