declare const OPENMLS_RECOVERY_TEST: boolean;

const storageKey = '0xdmme-message-protection';

/** Whether this build carries the message protection library. */
export function protectionIncluded(): boolean {
  return typeof OPENMLS_RECOVERY_TEST !== 'undefined' && OPENMLS_RECOVERY_TEST;
}

function remembered(): boolean {
  try {
    return localStorage.getItem(storageKey) === '1';
  } catch {
    return false;
  }
}

let page: boolean | undefined;

/** The formats this page uses until it closes. The first readers are created
 * before the session answers, so the page starts from the last answer; a
 * different one restarts it instead of changing formats under open work. */
export function pageProtection(): boolean {
  return (page ??= protectionIncluded() && remembered());
}

/** Keeps the server's answer for the next start. False when the browser did
 * not keep it, so the caller never restarts in a loop. */
export function rememberProtection(active: boolean): boolean {
  try {
    if (active) localStorage.setItem(storageKey, '1');
    else localStorage.removeItem(storageKey);
  } catch {
    return false;
  }
  return remembered() === active;
}
