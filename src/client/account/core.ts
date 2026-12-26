import { t } from '../../shared/i18n/index.ts';
import { fetchApi, readApiJson } from '../api-response/index.ts';
import { uuid } from '../../shared/account/index.ts';
import type { AccountSession } from '../../shared/account/index.ts';

/** Where the account form is: the settings of an open account, a page that
 * offers to sign in, or the sign-in window. */
export type AccountPlace = 'settings' | 'login' | 'window';

/** Mutable account lifecycle state, owned only by startAccount. Feature owners
 * receive narrow immutable snapshots and explicit operations, never this object. */
export interface AccountCore {
  session: AccountSession | null;
  /** Message of the account card and of the sidebar. */
  status: string;
  profileStatus: string;
  /** One wallet or profile operation at a time. */
  busy: boolean;
  /** Bumped whenever a pending wallet result must be discarded. */
  epoch: number;
  disposed: boolean;
  /** Keeps the picker open with a session, to confirm the account's wallet. */
  forcePicker: boolean;
  mounted: HTMLElement | null;
  mountMode: AccountPlace;
}

export type AccountSnapshot = Readonly<Omit<AccountCore, 'session'>> & {
  readonly session: Readonly<AccountSession> | null;
};

/** Nothing is happening: the card only invites the person to sign in. */
export function idleStatus(): string {
  return t('Connect your wallet to sign in.');
}

export function createCore(): AccountCore {
  return {
    session: null,
    status: idleStatus(),
    profileStatus: '',
    busy: false,
    epoch: 0,
    disposed: false,
    forcePicker: false,
    mounted: null,
    mountMode: 'settings',
  };
}

export function node<T extends HTMLElement>(
  core: Pick<AccountSnapshot, 'mounted'>,
  selector: string,
): T | null {
  return core.mounted?.querySelector<T>(selector) ?? null;
}

export async function api(
  path: string,
  options: { input?: unknown; csrf?: string } = {},
): Promise<unknown> {
  const response = await fetchApi(`account/${path}`, `/api/account/${path}`, {
    method: options.input === undefined ? 'GET' : 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    headers:
      options.input === undefined
        ? {}
        : {
            'Content-Type': 'application/json',
            ...(options.csrf ? { 'X-Hash-Talk-CSRF': options.csrf } : {}),
          },
    ...(options.input === undefined
      ? {}
      : { body: JSON.stringify(options.input) }),
    signal: AbortSignal.timeout(8000),
  });
  const data = await readApiJson(response, `account/${path}`);
  return data;
}

const loginDeviceKey = 'hash-talk:login-device';
/** A new id for this browser when the current one's keys are gone, kept only
 * once a session confirms it. */
export function loginDeviceId(keysLost: boolean): string {
  return keysLost ? crypto.randomUUID() : deviceId();
}
export function forgetDeviceId(): void {
  localStorage.removeItem(loginDeviceKey);
}
/** False while nobody has started a sign-in in this browser. */
export function signInStarted(): boolean {
  return localStorage.getItem(loginDeviceKey) !== null;
}
export function deviceId(): string {
  const stored = localStorage.getItem(loginDeviceKey);
  if (stored) return uuid(stored);
  const id = crypto.randomUUID();
  localStorage.setItem(loginDeviceKey, id);
  return id;
}
