import type { AccountSession } from '../../shared/account/index.ts';
import { t } from '../../shared/i18n/index.ts';
import type { CapsuleReference } from '../../shared/openmls-pilot/index.ts';
import { showToast } from '../toast/index.ts';
import { prepareRecoveryCode, recoveryCodeStatus } from './recovery-code.ts';
import type { RecoveryCodePort } from './recovery-code.ts';
import {
  confirmRecoveryCodeReplacement,
  requireWalletForCode,
  showRecoveryCode,
  showRestoreMessaging,
} from './recovery-code-dialog.ts';

interface RestoreSettings {
  hasLocalMaterial(session: AccountSession): Promise<boolean>;
  restore(
    session: AccountSession,
    code: string,
    signal: AbortSignal,
  ): Promise<void>;
  ready(signal: AbortSignal): Promise<void>;
}

export class RecoveryCodeSettings {
  private session: AccountSession | null = null;
  private context = new AbortController();
  private host: HTMLElement | null = null;
  private statusRevision = 0;
  private readonly port: RecoveryCodePort;
  private readonly confirmWallet: () => void;
  private readonly restoration: RestoreSettings | undefined;

  constructor(
    port: RecoveryCodePort,
    confirmWallet: () => void,
    restoration?: RestoreSettings,
  ) {
    this.port = port;
    this.confirmWallet = confirmWallet;
    this.restoration = restoration;
  }

  setSession(session: AccountSession | null): void {
    const changed =
      session?.accountId !== this.session?.accountId ||
      session?.deviceId !== this.session?.deviceId;
    this.session = session;
    if (changed) {
      this.context.abort();
      this.context = new AbortController();
      this.refreshStatus();
    }
  }

  /** The required setup step; false while the account still has no code. */
  async afterPrivacy(
    session: AccountSession,
    lifecycle: AbortSignal,
  ): Promise<boolean> {
    const signal = AbortSignal.any([lifecycle, this.context.signal]);
    const current = await recoveryCodeStatus(this.port, session, signal);
    if (current !== null) return true;
    if (signal.aborted) return false;
    if (session.walletConfirmed) return this.show(session, null, signal);
    // A device linked by QR confirms the wallet first; the setup then resumes.
    if (await requireWalletForCode(signal)) this.confirmWallet();
    return false;
  }

  mount(host: HTMLElement | null): void {
    this.host = host;
    this.refreshStatus();
  }

  private refreshStatus(): void {
    const revision = ++this.statusRevision;
    const host = this.host;
    if (!host?.isConnected) return;
    host.replaceChildren();
    const session = this.session;
    if (!session) return;
    const signal = this.context.signal;
    const isCurrent = () =>
      revision === this.statusRevision && host.isConnected && !signal.aborted;
    void this.readMountedStatus(session, signal, isCurrent)
      .then(async (current) => {
        const restore = !!current && (await this.canRestore(session));
        if (!isCurrent()) return;
        if (restore) this.mountRestore(host, signal);
        else this.mountButton(host, current, signal);
      })
      .catch(async () => {
        const restore = await this.canRestore(session).catch(() => false);
        if (!isCurrent()) return;
        if (restore) {
          this.mountRestore(host, signal);
          return;
        }
        const status = document.createElement('p');
        status.textContent = t('Recovery code settings are unavailable.');
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.textContent = t('Try again');
        retry.addEventListener('click', () => {
          if (isCurrent()) this.refreshStatus();
        });
        host.replaceChildren(status, retry);
      });
  }

  private async readMountedStatus(
    session: AccountSession,
    signal: AbortSignal,
    isCurrent: () => boolean,
  ): Promise<CapsuleReference | null> {
    try {
      return await recoveryCodeStatus(this.port, session, signal);
    } catch (error) {
      if (!isCurrent()) throw error;
      // The verified signer or network may resume just after the settings panel
      // mounts. Retry once while this same panel and session still own the read.
      await new Promise<void>((resolve) => setTimeout(resolve, 750));
      if (!isCurrent()) throw error;
      return recoveryCodeStatus(this.port, session, signal);
    }
  }

  private async canRestore(session: AccountSession): Promise<boolean> {
    return (
      this.restoration !== undefined &&
      !(await this.restoration.hasLocalMaterial(session))
    );
  }

  private mountRestore(host: HTMLElement, signal: AbortSignal): void {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = t('Restore message history');
    button.addEventListener('click', () => {
      if (signal.aborted) return;
      button.disabled = true;
      void this.openRestore().finally(() => {
        button.disabled = false;
      });
    });
    host.replaceChildren(button);
  }

  /** Asks for the recovery code of the current session, from any screen. */
  async openRestore(): Promise<void> {
    const { session, restoration } = this;
    const signal = this.context.signal;
    if (!session || !restoration) return;
    if (!session.walletConfirmed) {
      this.confirmWallet();
      return;
    }
    try {
      const restored = await showRestoreMessaging(
        (code) => restoration.restore(session, code, signal),
        signal,
      );
      if (restored && !signal.aborted) this.ready(signal);
    } catch {
      if (!signal.aborted)
        showToast(t('Could not open recovery code settings.'));
    }
  }

  private mountButton(
    host: HTMLElement,
    current: CapsuleReference | null,
    signal: AbortSignal,
  ): void {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = current
      ? t('Replace recovery code')
      : t('Set up recovery code');
    button.addEventListener('click', () => {
      button.disabled = true;
      void this.start(current, signal)
        .catch(() => {
          if (!signal.aborted)
            showToast(t('Could not open recovery code settings.'));
        })
        .finally(() => {
          button.disabled = false;
        });
    });
    host.replaceChildren(button);
  }

  private async start(
    current: CapsuleReference | null,
    signal: AbortSignal,
  ): Promise<void> {
    if (current && !(await confirmRecoveryCodeReplacement(signal))) return;
    signal.throwIfAborted();
    const session = this.session;
    if (!session) return;
    if (!session.walletConfirmed) {
      this.confirmWallet();
      return;
    }
    const verified = await recoveryCodeStatus(this.port, session, signal);
    if (verified?.id !== current?.id)
      throw new Error('Recovery code status changed.');
    await this.show(session, verified, signal);
  }

  private async show(
    session: AccountSession,
    current: CapsuleReference | null,
    signal: AbortSignal,
  ): Promise<boolean> {
    const draft = prepareRecoveryCode({
      port: this.port,
      session,
      current,
      signal,
    });
    const saved = await showRecoveryCode({
      draft,
      firstSetup: current === null,
      signal,
    });
    if (!saved || signal.aborted) return saved;
    this.refreshStatus();
    showToast(t('Recovery code saved.'));
    this.prepareMessaging(signal);
    return true;
  }

  private ready(signal: AbortSignal): void {
    this.refreshStatus();
    showToast(t('Message history restored.'));
    this.prepareMessaging(signal);
  }

  private prepareMessaging(signal: AbortSignal): void {
    void this.restoration?.ready(signal).catch(() => {
      if (!signal.aborted)
        showToast(t('Open a conversation to finish messaging setup.'));
    });
  }
}
