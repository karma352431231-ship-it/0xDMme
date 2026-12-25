import {
  decodeCanonicalBase64,
  encodeCanonicalBase64,
} from '../base64/index.ts';
import { canonicalAddress, ecosystem } from '../wallet-identity/index.ts';
import type { Ecosystem } from '../wallet-identity/index.ts';
export const profileLimit = 3_000_000;
export const encryptedProfileLimit = profileLimit + 65_536;

export class AccountError extends Error {
  readonly status: number;
  readonly code: 'stale-send-material' | undefined;
  constructor(status: number, message: string, code?: 'stale-send-material') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function object(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new AccountError(400, 'Invalid data.');
  return value as Record<string, unknown>;
}

export function keys(value: Record<string, unknown>, expected: string[]): void {
  if (
    Object.keys(value).length !== expected.length ||
    expected.some((key) => !Object.hasOwn(value, key))
  )
    throw new AccountError(400, 'Invalid fields.');
}

export function boundedText(value: unknown, maximum: number): string {
  if (typeof value !== 'string' || value.length > maximum || value.length === 0)
    throw new AccountError(400, 'Invalid text.');
  return value;
}

export function uuid(value: unknown): string {
  const result = boundedText(value, 36);
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(
      result,
    )
  )
    throw new AccountError(400, 'Invalid identifier.');
  return result;
}

export function displayName(value: unknown): string {
  if (typeof value !== 'string') throw new AccountError(400, 'Invalid name.');
  const name = value.normalize('NFC').trim();
  if (name.length > 80 || /[\p{Cc}\p{Cf}]/u.test(name))
    throw new AccountError(400, 'Invalid name.');
  return name;
}

export interface AccountSession {
  accountId: string;
  ecosystem: Ecosystem;
  address: string;
  name: string;
  deviceId: string;
  deviceState: 'pending';
  historyAuthorized: false;
  expiresAt: string;
  csrf: string;
  profileRevision: number;
  walletConfirmed?: boolean;
  /** The wallet that confirmed this session, when it is not simply the
   * account's main wallet: a backup wallet opens its own recovery capsule. */
  wallet?: { ecosystem: Ecosystem; address: string };
  /** The server accepts only protected messages from this account. */
  protectedMessages?: true;
}

export interface EncryptedProfile {
  version: 1;
  revision: number;
  iv: string;
  ciphertext: string;
}

export function accountSession(value: unknown): AccountSession {
  const data = object(value);
  const expiresAt = boundedText(data['expiresAt'], 32);
  if (
    !Number.isFinite(Date.parse(expiresAt)) ||
    (data['walletConfirmed'] !== undefined &&
      typeof data['walletConfirmed'] !== 'boolean') ||
    data['deviceState'] !== 'pending' ||
    data['historyAuthorized'] !== false
  )
    throw new AccountError(400, 'Invalid session.');
  const network = ecosystem(data['ecosystem']);
  const address = canonicalAddress(network, data['address']);
  const csrf = boundedText(data['csrf'], 64);
  if (
    !/^[0-9a-f]{64}$/u.test(csrf) ||
    typeof data['profileRevision'] !== 'number' ||
    !Number.isSafeInteger(data['profileRevision']) ||
    data['profileRevision'] < 0
  )
    throw new AccountError(400, 'Invalid session.');
  return {
    accountId: uuid(data['accountId']),
    ecosystem: network,
    address,
    name: displayName(data['name']),
    deviceId: uuid(data['deviceId']),
    deviceState: 'pending',
    historyAuthorized: false,
    expiresAt,
    csrf,
    profileRevision: data['profileRevision'],
    walletConfirmed: data['walletConfirmed'] === true,
    ...sessionWallet(data['wallet']),
    ...sessionProtection(data['protectedMessages']),
  };
}
function sessionProtection(
  value: unknown,
): Pick<AccountSession, 'protectedMessages'> {
  if (value === undefined) return {};
  if (value !== true) throw new AccountError(400, 'Invalid session.');
  return { protectedMessages: true };
}
function sessionWallet(value: unknown): Pick<AccountSession, 'wallet'> {
  if (value === undefined) return {};
  const data = object(value);
  keys(data, ['ecosystem', 'address']);
  const network = ecosystem(data['ecosystem']);
  return {
    wallet: {
      ecosystem: network,
      address: canonicalAddress(network, data['address']),
    },
  };
}
/** The wallet identity that confirmed a session: its own wallet when the
 * server names one, otherwise the account's main wallet. */
export function confirmingWallet(session: AccountSession): {
  accountId: string;
  ecosystem: Ecosystem;
  address: string;
} {
  return {
    accountId: session.accountId,
    ecosystem: session.wallet?.ecosystem ?? session.ecosystem,
    address: session.wallet?.address ?? session.address,
  };
}
export function requireWalletSession(session: AccountSession): void {
  if (session.walletConfirmed !== true)
    throw new AccountError(
      403,
      'Confirm your wallet in this session to perform this action.',
    );
}

export function base64(
  value: unknown,
  maximum: number,
): Uint8Array<ArrayBuffer> {
  const encoded = boundedText(value, Math.ceil(maximum / 3) * 4);
  try {
    return decodeCanonicalBase64(encoded, maximum);
  } catch {
    throw new AccountError(400, 'Invalid encoding.');
  }
}

export function encode(bytes: Uint8Array): string {
  return encodeCanonicalBase64(bytes);
}

export function profileEnvelope(value: unknown): EncryptedProfile {
  const data = object(value);
  keys(data, ['version', 'revision', 'iv', 'ciphertext']);
  if (
    data['version'] !== 1 ||
    typeof data['revision'] !== 'number' ||
    !Number.isSafeInteger(data['revision']) ||
    data['revision'] < 1
  )
    throw new AccountError(400, 'Invalid version.');
  if (
    base64(data['iv'], 12).length !== 12 ||
    base64(data['ciphertext'], encryptedProfileLimit).length < 16
  )
    throw new AccountError(400, 'Invalid encrypted profile.');
  return {
    version: 1,
    revision: data['revision'],
    iv: boundedText(data['iv'], 16),
    ciphertext: boundedText(
      data['ciphertext'],
      Math.ceil(encryptedProfileLimit / 3) * 4,
    ),
  };
}
