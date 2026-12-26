import { measuredLoad, timedLoad } from '../chat-sync-diagnostics/index.ts';
import type { LoadTrace } from '../chat-sync-diagnostics/index.ts';
import { t, translatedError } from '../../shared/i18n/index.ts';
import { navigateApp } from '../app-navigation/index.ts';
import { fetchApi, readApiJson } from '../api-response/index.ts';
import { AccountError, accountSession } from '../../shared/account/index.ts';
import type { AccountSession } from '../../shared/account/index.ts';
import { discoverWallets, SolanaConnectionError } from '../wallet/index.ts';
import type { ProfilePreferences } from '../account-profile/index.ts';
import {
  prepareLoginOpening,
  loginOpeningTicket,
  rememberLoginOpening,
  forgetLoginOpening,
} from '../wallet-opening/index.ts';
import { ApprovalFlow } from './approval-flow.ts';
import {
  api,
  createCore,
  forgetDeviceId,
  idleStatus,
  loginDeviceId,
  node,
} from './core.ts';
import type { AccountPlace } from './core.ts';
import { WalletLogin } from './login.ts';
import { AccountPrivateProfile } from './private-profile.ts';
import type { ProfileOptions } from './private-profile.ts';
import { createSessionDeadline } from './session-deadline.ts';
import {
  SessionRestoreRetry,
  sessionUnanswered,
} from './session-restore-retry.ts';
import { accountTemplate } from './template.ts';
import { AccountView } from './view.ts';
import { WalletPicker } from './wallet-picker.ts';
import { createWalletReturn, launchMobileWallet } from './wallet-return.ts';

function mobileOpeningOptions(enabled?: true) {
  if (!enabled) return {};
  return {
    prepareOpening: prepareLoginOpening,
    openingTicket: loginOpeningTicket,
    rememberOpening: rememberLoginOpening,
    forgetOpening: forgetLoginOpening,
  };
}

/**
 * The account screen: session lifecycle and the one-operation-at-a-time rule.
 * Choosing a wallet, the approval request, the wallet login, the private
 * profile and the rendering live in their own modules of this folder.
 */
export { signInStarted } from './core.ts';
export function startAccount(
  options: {
    mobileOpening?: true;
    /** The first session read ended without a session; false means no answer. */
    signedOut?: (answered: boolean) => void;
    changed: (session: AccountSession | null) => void;
    /** Opens the sign-in window. Without it the page itself lists wallets. */
    signIn?: () => void;
  } & ProfileOptions,
) {
  const core = createCore();
  // The approval request is read (and the URL cleaned) before wallets are discovered.
  const approval = new ApprovalFlow(
    {
      read: () => ({
        busy: core.busy,
        epoch: core.epoch,
        disposed: core.disposed,
        mounted: core.mounted,
      }),
      invalidate,
      notice,
    },
    {
      render,
      walletAvailable: (id) => wallets.get(id) !== undefined,
      openingDiagnostic: () => walletReturn.openingDiagnostic(),
      reset: () => {
        profile.clear();
        login.stopObserving();
        setSession(null);
      },
    },
  );
  const wallets = discoverWallets();
  const profile = new AccountPrivateProfile(
    {
      read: () => ({
        session: core.session,
        status: core.status,
        busy: core.busy,
        epoch: core.epoch,
        disposed: core.disposed,
        mounted: core.mounted,
      }),
      notice,
      profileNotice: (message) => {
        core.profileStatus = message;
      },
      withBusy,
    },
    options,
    {
      setSession,
      render,
      renderSidebar: () => view.renderSidebar(),
      operation,
    },
  );
  const deadline = createSessionDeadline({
    refresh: readCurrentSession,
    extended: (expiresAt) => {
      if (core.session) core.session = { ...core.session, expiresAt };
    },
    expired: () => {
      core.epoch++;
      profile.clear();
      setSession(null);
      core.status = t('Session expired. Sign in again.');
      render();
    },
  });
  const restoreRetry = new SessionRestoreRetry({
    ready: () => !core.busy && !core.session && !approval.only,
    restore: () => void operation(restore),
  });
  const walletReturn = createWalletReturn({
    expectedAccount: () => core.session,
    api,
    deviceId: currentLoginDevice,
    openWallet: launchMobileWallet,
    ...mobileOpeningOptions(options.mobileOpening),
    changed: () => render(),
    message: (text) => {
      core.status = text;
      render();
    },
    authenticated: async (authenticated) => {
      setSession(authenticated);
      core.status = t('Opening your account…');
      await profile.load(authenticated, 'login');
    },
  });
  const login = new WalletLogin({
    account: {
      read: () => ({
        session: core.session,
        busy: core.busy,
        epoch: core.epoch,
        disposed: core.disposed,
        forcePicker: core.forcePicker,
      }),
      invalidate,
      notice,
      withBusy,
    },
    wallets,
    approval,
    walletReturn,
    deviceId: currentLoginDevice,
    host: {
      render,
      setSession,
      openAccount: (session) => profile.load(session, 'login'),
      chooseSecondWallet: (message) => requestPicker(message),
      logout: () => void operation(logout),
    },
  });
  const picker = new WalletPicker(
    {
      read: () => ({ mounted: core.mounted, busy: core.busy }),
      request: () => {
        core.forcePicker = true;
      },
    },
    wallets,
    {
      visible: () =>
        (core.session === null || core.forcePicker) &&
        !approval.only &&
        !restoreRetry.waiting &&
        // One thing at a time: the request already in a wallet comes first.
        !(core.mountMode === 'window' && walletReturn.state()),
      choose: (id) => void operation(() => login.login(id)),
      render,
      pinned: () => core.mountMode === 'window',
      openWindow: () => {
        if (core.session || !options.signIn) return false;
        options.signIn();
        return true;
      },
    },
  );
  const view = new AccountView({
    read: () => ({
      session: core.session,
      status: core.status,
      profileStatus: core.profileStatus,
      busy: core.busy,
      disposed: core.disposed,
      mounted: core.mounted,
      mountMode: core.mountMode,
      reconnecting: restoreRetry.waiting,
    }),
    copied: (message) => {
      core.status = core.profileStatus = message;
    },
    signIn: () => (options.signIn ?? (() => navigateApp('#settings')))(),
    picker,
    approval,
    profile,
    walletReturn,
  });
  picker.observeDiscovery();

  function currentLoginDevice(): string {
    return loginDeviceId(options.deviceKeysLost?.() === true);
  }
  function invalidate(): number {
    return ++core.epoch;
  }
  function notice(message: string): void {
    core.status = message;
  }
  /** Private saves and statement signing share the existing account busy window. */
  async function withBusy<T>(work: () => Promise<T>): Promise<T> {
    core.busy = true;
    try {
      return await work();
    } finally {
      core.busy = false;
    }
  }

  function render(): void {
    view.render();
  }
  function setSession(value: AccountSession | null): void {
    core.session = value;
    core.forcePicker = false;
    if (value) localStorage.setItem('hash-talk:login-device', value.deviceId);
    picker.close();
    if (value) {
      restoreRetry.stop();
      deadline.track(value);
    } else deadline.stop();
    options.changed(value);
  }
  /** The session as the server holds it now, or null when signed out there. */
  async function readCurrentSession(): Promise<AccountSession | null> {
    const response = await fetchApi('account/session', '/api/account/session', {
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    });
    if (response.status === 401) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    return accountSession(await readApiJson(response, 'account/session'));
  }
  async function operation(work: () => Promise<void>): Promise<void> {
    if (core.busy || core.disposed) return;
    const approvalRequest = approval.incoming;
    core.busy = true;
    render();
    const timer = window.setTimeout(() => {
      // Injected wallet prompts cannot be cancelled by the dapp. Invalidate
      // their result and keep one operation until the provider settles.
      core.epoch++;
      core.status = t(
        'The wallet did not complete the request. Close or reject the request in your wallet before trying again.',
      );
      render();
    }, approval.operationTimeout());
    try {
      await work();
    } catch (error: unknown) {
      approval.reportFailure(error, approvalRequest);
      core.status =
        error instanceof AccountError || error instanceof SolanaConnectionError
          ? translatedError(error.message)
          : t(
              'Operation not completed. Check your wallet and connection, then try again.',
            );
    } finally {
      window.clearTimeout(timer);
      core.busy = false;
      render();
      // Without a session the change waits for the next operation, as before.
      if (core.session && login.takeProviderChange()) void operation(logout);
    }
  }
  async function logout(): Promise<void> {
    const current = core.session;
    core.epoch++;
    login.stopObserving();
    profile.clear();
    // The id must change before the keys-lost state ends with the session.
    if (options.deviceKeysLost?.()) forgetDeviceId();
    setSession(null);
    core.status = t('Signing out…');
    render();
    try {
      if (options.mobileOpening) await forgetLoginOpening();
    } finally {
      if (current) await api('logout', { input: {}, csrf: current.csrf });
    }
    core.status = t('Session ended.');
  }
  function restore(): Promise<void> {
    if (approval.only) return approval.restore();
    return measuredLoad('account-restore', restoreAccount);
  }
  /** Back from the wallet app, the address waits for a confirmation. */
  async function resumeWalletReturn(): Promise<void> {
    if (approval.incoming) return;
    await walletReturn.refresh();
    if (walletReturn.state()) options.signIn?.();
  }
  async function restoreAccount(trace: LoadTrace | undefined): Promise<void> {
    const current = core.epoch;
    try {
      // A 401 is an expected signed-out state; other failures must be visible.
      const response = await timedLoad(trace, 'session', () =>
        fetchApi('account/session', '/api/account/session', {
          credentials: 'same-origin',
          cache: 'no-store',
          redirect: 'error',
          signal: AbortSignal.timeout(8000),
        }),
      );
      if (!restoreContextIsCurrent(current)) return;
      if (response.status === 401) {
        trace?.point('complete', { loadOutcome: 'unavailable' });
        restoredSignedOut();
        await resumeWalletReturn();
        return;
      }
      const restored = accountSession(
        await readApiJson(response, 'account/session'),
      );
      if (!restoreContextIsCurrent(current)) return;
      setSession(restored);
      // A resumed/new tab can have the old session cookie while a newly signed
      // handoff is still awaiting the original browser's explicit confirmation.
      if (options.mobileOpening) await walletReturn.refresh();
      core.status = t('Opening your account…');
      await timedLoad(trace, 'profile', () => profile.load(restored));
    } catch (error: unknown) {
      trace?.point('failed', { loadOutcome: 'failed' });
      restoreFailed(error, current);
    }
    render();
  }
  /** Without an answer the page keeps asking; it never claims to be signed out. */
  function restoreFailed(error: unknown, current: number): void {
    if (!core.session) options.signedOut?.(false);
    const unanswered = !core.session && sessionUnanswered(error);
    if (unanswered && restoreContextIsCurrent(current)) {
      restoreRetry.start();
      core.status = t('Could not connect. Trying again automatically…');
      return;
    }
    restoreRetry.stop();
    core.status =
      error instanceof AccountError
        ? translatedError(error.message)
        : t(
            'Could not recover the session or open the private profile. Check your connection.',
          );
  }
  function restoredSignedOut(): void {
    options.signedOut?.(true);
    if (!restoreRetry.waiting) return;
    restoreRetry.stop();
    core.status = idleStatus();
  }
  function restoreContextIsCurrent(current: number): boolean {
    return current === core.epoch && !approval.only && !core.disposed;
  }
  const receiveWalletRequest = () => approval.receive();
  const checkApprovalDeadline = () => approval.checkDeadline();
  function dispose(event: PageTransitionEvent): void {
    if (event.persisted) return;
    core.disposed = true;
    core.epoch++;
    deadline.stop();
    restoreRetry.stop();
    approval.close();
    profile.clear();
    login.stopObserving();
    picker.stopObserving();
    walletReturn.close();
    wallets.close();
    window.removeEventListener('pagehide', dispose);
    window.removeEventListener('hashchange', receiveWalletRequest);
    window.removeEventListener('pageshow', checkApprovalDeadline);
    window.removeEventListener('focus', checkApprovalDeadline);
    document.removeEventListener('visibilitychange', checkApprovalDeadline);
  }
  window.addEventListener('pagehide', dispose);
  window.addEventListener('hashchange', receiveWalletRequest);
  window.addEventListener('pageshow', checkApprovalDeadline);
  window.addEventListener('focus', checkApprovalDeadline);
  document.addEventListener('visibilitychange', checkApprovalDeadline);
  void operation(restore);
  view.bindSidebar();
  function requestPicker(message: string): void {
    picker.request();
    core.status = message;
    render();
  }
  function mount(
    container: HTMLElement,
    mode: AccountPlace = 'settings',
  ): void {
    core.mountMode = mode;
    core.mounted = container;
    container.innerHTML = accountTemplate; // Authored templates only.
    picker.mount(container);
    node(core, '[data-wallet-approve]')?.addEventListener('click', () => {
      if (approval.incoming && !core.busy)
        void operation(() => login.login(approval.walletId()));
    });
    node(core, '[data-wallet-confirm]')?.addEventListener('click', () => {
      void operation(walletReturn.confirm);
    });
    node(core, '[data-wallet-cancel]')?.addEventListener('click', () => {
      void operation(walletReturn.cancel);
    });
    node(core, '[data-logout]')?.addEventListener('click', () => {
      void operation(logout);
    });
    profile.bind();
    node(core, '[data-account-finish]')?.addEventListener('click', () => {
      requestPicker(
        t(
          "Choose this account's wallet to finish signing in and open your keys.",
        ),
      );
    });
    // The header photo and the private profile's Change photo open one picker.
    for (const selector of [
      '[data-profile-avatar]',
      '[data-private-photo-change]',
    ])
      node(core, selector)?.addEventListener('click', () => {
        document.getElementById('account-avatar')?.click();
      });
    node(core, '[data-profile-copy]')?.addEventListener('click', () =>
      view.copyWallet(),
    );
    render();
  }
  /** Wallet work that may switch the selected wallet account, such as
   * signing with a wallet being added. The switch signs this page out only
   * after the work ends, as it does after any other account operation. */
  async function withAnotherWallet<T>(work: () => Promise<T>): Promise<T> {
    if (core.busy) throw new Error('Wait for the current operation.');
    try {
      return await withBusy(work);
    } finally {
      if (core.session && login.takeProviderChange()) void operation(logout);
    }
  }
  return {
    signStatement: (message: string) => login.signStatement(message),
    detectedWallets: () => wallets.list(),
    sessionWallet: () => login.sessionConnection(),
    withAnotherWallet,
    backupProfile: () => profile.backup(),
    backupReminder: () => profile.backupReminder(),
    savePrivacy: (changes: Partial<ProfilePreferences>) =>
      profile.savePrivacy(changes),
    async acceptLinkedSession(linked: AccountSession): Promise<void> {
      setSession(linked);
      await profile.load(linked);
      render();
    },
    confirmWallet(): void {
      picker.request();
      location.hash = '#configuracoes';
      core.status = t(
        "Confirm your account's wallet to enable sensitive actions in this session.",
      );
      render();
    },
    mountPrivacy: (host: HTMLElement) => profile.mountPrivacy(host),
    mountReminder: (host: HTMLElement) => profile.mountReminder(host),
    privacyPreferences: () => profile.privacyPreferences(),
    sharedProfile: () => profile.shared(),
    approvalPage: approval.page,
    /** This tab is confirming a request of another browser. */
    approving: () => approval.only,
    refreshPrivate: () => profile.refresh(),
    canActivate: () =>
      !core.busy &&
      profile.clean &&
      !walletReturn.state() &&
      !approval.incoming,
    mount,
  };
}
