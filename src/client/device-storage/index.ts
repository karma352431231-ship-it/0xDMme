import { t } from '../../shared/i18n/index.ts';
import type { DirectoryEvent } from '../../shared/devices/index.ts';
import {
  canonical,
  digest,
  verifyHistory,
  deviceIdentity,
  fingerprint,
} from '../../shared/devices/index.ts';
import { checkIdentity, createIdentity } from '../device-keys/index.ts';
import type { LocalIdentity } from '../device-keys/index.ts';
import type { OpeningPending } from '../../shared/wallet-opening/index.ts';

interface Checkpoint {
  events: DirectoryEvent[];
  trustedRoot: string | null;
}
interface OpeningReceiverRecord {
  identity: LocalIdentity;
  expires: number;
}
/** One expiring public handoff, alongside the browser's non-exportable receiver. */
export function readOpeningPending(): Promise<unknown> {
  return transaction('wallet-opening-pending', (_store, value) => value);
}
export function saveOpeningPending(value: OpeningPending): Promise<void> {
  return transaction('wallet-opening-pending', (store) => {
    store.put(value, 'wallet-opening-pending');
  });
}
export function clearOpeningPending(ticket?: string): Promise<void> {
  return transaction('wallet-opening-pending', (store, value) => {
    if (
      ticket !== undefined &&
      (typeof value !== 'object' ||
        value === null ||
        !('ticket' in value) ||
        value.ticket !== ticket)
    )
      return;
    store.delete('wallet-opening-pending');
  });
}
export async function storedOpeningReceiverIdentity(
  receiver: string,
): Promise<LocalIdentity> {
  const record = await transaction(
    'wallet-opening-receiver',
    (_store, value) => value as OpeningReceiverRecord | undefined,
  );
  if (!record || record.identity.public.wrapping !== receiver)
    throw new Error(
      'The receiver for this sign-in is unavailable. Start again.',
    );
  // Expiry limits reuse for new entries. A live entry keeps its exact receiver;
  // only its server deadline and session grant retrieval of the ciphertext.
  await checkIdentity(record.identity);
  return record.identity;
}
/** One bounded transport receiver, separate from account/device authority.
 * Only non-exportable CryptoKeys live here; no recovery signature is persisted. */
export async function openingReceiverIdentity(): Promise<LocalIdentity> {
  const stored = await transaction(
    'wallet-opening-receiver',
    (_store, value) => value as OpeningReceiverRecord | undefined,
  );
  if (stored && stored.expires > Date.now()) {
    await checkIdentity(stored.identity);
    return stored.identity;
  }
  const identity = await createIdentity(
    crypto.randomUUID(),
    t('Account opening'),
  );
  const record = await transaction(
    'wallet-opening-receiver',
    (store, value) => {
      const current = value as OpeningReceiverRecord | undefined;
      if (current && current.expires > Date.now()) return current;
      const next = { identity, expires: Date.now() + 300_000 };
      store.put(next, 'wallet-opening-receiver');
      return next;
    },
  );
  await checkIdentity(record.identity);
  return record.identity;
}
function transaction<T>(
  key: string,
  operation: (store: IDBObjectStore, value: unknown) => T,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const opening = indexedDB.open('0xdmme-device-authority', 1);
    let database: IDBDatabase | undefined;
    let active: IDBTransaction | undefined;
    let result: T;
    let settled = false;
    const timeout = setTimeout(fail, 5000);
    function fail() {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      try {
        active?.abort();
      } catch {
        /* A completed transaction cannot be aborted. */
      }
      database?.close();
      reject(
        new Error(
          'Device storage unavailable. No local authorization was confirmed.',
        ),
      );
    }
    opening.onerror = fail;
    opening.onblocked = fail;
    opening.onupgradeneeded = () => {
      if (settled) opening.transaction?.abort();
      else opening.result.createObjectStore('records');
    };
    opening.onsuccess = () => {
      database = opening.result;
      if (settled) {
        database.close();
        return;
      }
      // Identity keys and pinned roots must request persistent completion before
      // an authorization can be published. Browser defaults may be relaxed.
      active = database.transaction('records', 'readwrite', {
        durability: 'strict',
      });
      const store = active.objectStore('records');
      const read = store.get(key);
      read.onsuccess = () => {
        try {
          result = operation(store, read.result as unknown);
        } catch {
          fail();
        }
      };
      active.onerror = fail;
      active.onabort = fail;
      active.oncomplete = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        database?.close();
        resolve(result);
      };
    };
  });
}
export function exclusive<T>(
  accountId: string,
  operation: () => Promise<T>,
  waitMs = 8000,
): Promise<T> {
  return locked(`0xdmme-device-authority:${accountId}`, operation, waitMs);
}
/** Checkpoint publication and local staging share this short lock. Work is
 * limited to local key verification and storage, with no SDK or network IO. */
export function withDeviceCheckpoint<T>(
  accountId: string,
  operation: () => Promise<T>,
  waitMs = 8000,
): Promise<T> {
  return locked(`0xdmme-device-checkpoint:${accountId}`, operation, waitMs);
}
function locked<T>(
  name: string,
  operation: () => Promise<T>,
  waitMs: number,
): Promise<T> {
  if (!navigator.locks)
    throw new Error(
      'This browser lacks the required cross-tab locking. Use an updated browser.',
    );
  return navigator.locks.request(
    name,
    { mode: 'exclusive', signal: AbortSignal.timeout(waitMs) },
    operation,
  );
}
/** A stored key pair is tested when it is first read. Later reads by the same
 * holder still consult the record, so a removed or replaced identity is
 * noticed, but keep using the very keys that passed while it is unchanged. */
async function testedIdentity(
  stored: LocalIdentity,
  tested: LocalIdentity | null | undefined,
): Promise<LocalIdentity> {
  if (tested && canonical(tested.public) === canonical(stored.public))
    return tested;
  await checkIdentity(stored);
  return stored;
}
export async function localIdentity(
  accountId: string,
  deviceId: string,
  name: string,
  tested?: LocalIdentity | null,
): Promise<LocalIdentity> {
  const key = `identity:${accountId}:${deviceId}`;
  const stored = await transaction(
    key,
    (_store, value) => value as LocalIdentity | undefined,
  );
  if (stored) return testedIdentity(stored, tested);
  const identity = await createIdentity(deviceId, name);
  return transaction(key, (store, existing) => {
    if (existing) throw new Error('Identity created in another tab.');
    store.add(identity, key);
    return identity;
  });
}
export async function storedIdentity(
  accountId: string,
  deviceId: string,
  tested?: LocalIdentity | null,
): Promise<LocalIdentity> {
  const identity = await transaction(
    `identity:${accountId}:${deviceId}`,
    (_store, value) => value as LocalIdentity | undefined,
  );
  if (!identity)
    throw new Error(
      'This device has no local key. Sign in and recover with authorization.',
    );
  return testedIdentity(identity, tested);
}
/** Public keys stored for a device id, without creating or checking an identity. */
export async function localDeviceKeys(
  accountId: string,
  deviceId: string,
): Promise<LocalIdentity['public'] | null> {
  const identity = await transaction(
    `identity:${accountId}:${deviceId}`,
    (_store, value) => value as LocalIdentity | undefined,
  );
  return identity?.public ?? null;
}
/** Asks the browser not to evict the device identity under storage pressure.
 * The browser decides; a refusal leaves the wallet recovery path available. */
export async function keepDeviceStorage(): Promise<void> {
  if (typeof navigator.storage?.persist !== 'function') return;
  await navigator.storage.persist();
}
export function nameIdentity(
  accountId: string,
  identity: LocalIdentity,
  name: string,
): Promise<LocalIdentity> {
  const next = {
    ...identity,
    public: deviceIdentity({ ...identity.public, name }),
  };
  return transaction(
    `identity:${accountId}:${identity.public.id}`,
    (store, existing) => {
      const current = existing as LocalIdentity | undefined;
      if (
        current?.public.signing !== identity.public.signing ||
        current.public.wrapping !== identity.public.wrapping
      )
        throw new Error('Local identity changed.');
      store.put(next, `identity:${accountId}:${identity.public.id}`);
      return next;
    },
  );
}
export function readCheckpoint(accountId: string): Promise<Checkpoint> {
  return transaction(`checkpoint:${accountId}`, (_store, value) => {
    if (value === undefined) return { events: [], trustedRoot: null };
    if (
      typeof value !== 'object' ||
      value === null ||
      !('events' in value) ||
      !Array.isArray(value.events) ||
      value.events.length > 128 ||
      !('trustedRoot' in value)
    )
      throw new Error('Invalid local checkpoint.');
    const checkpoint = value as Checkpoint;
    if (checkpoint.trustedRoot !== null) fingerprint(checkpoint.trustedRoot);
    return checkpoint;
  });
}
export function saveCheckpoint(
  accountId: string,
  checkpoint: Checkpoint,
): Promise<void> {
  return withDeviceCheckpoint(accountId, () =>
    transaction(`checkpoint:${accountId}`, (store, value) => {
      const existing = value as Checkpoint | undefined;
      if ((existing?.events.length ?? 0) > checkpoint.events.length)
        throw new Error('Old checkpoint.');
      if (
        existing?.trustedRoot &&
        existing.trustedRoot !== checkpoint.trustedRoot
      )
        throw new Error('Local root changed.');
      store.put(checkpoint, `checkpoint:${accountId}`);
    }),
  );
}
/** Move a pinned root only through a verified extension of the local journal.
 * Verification happens before the short IDB transaction; its old head is then
 * compared atomically so another tab cannot replace the reviewed checkpoint. */
export async function advanceCheckpoint(
  accountId: string,
  checkpoint: Checkpoint,
): Promise<void> {
  const existing = await readCheckpoint(accountId);
  const old = existing.events.at(-1);
  if (
    !old ||
    existing.trustedRoot !== (await digest(canonical(old.root))) ||
    canonical(checkpoint.events.slice(0, existing.events.length)) !==
      canonical(existing.events)
  )
    throw new Error('Migration does not extend the trusted local root.');
  const current = await verifyHistory(checkpoint.events, accountId);
  if (
    !current ||
    checkpoint.trustedRoot !== (await digest(canonical(current.root)))
  )
    throw new Error('New root without a verified transition.');
  return withDeviceCheckpoint(accountId, () =>
    transaction(`checkpoint:${accountId}`, (store, value) => {
      const actual = value as Checkpoint | undefined;
      if (
        !actual ||
        actual.trustedRoot !== existing.trustedRoot ||
        canonical(actual.events) !== canonical(existing.events)
      )
        throw new Error('Checkpoint changed during migration.');
      store.put(checkpoint, `checkpoint:${accountId}`);
    }),
  );
}
