import type { BackupKeyProtection } from '../backup-archive/index.ts';
import { t, translatedError } from '../../shared/i18n/index.ts';
import type { VoicePlayback } from '../voice-playback/index.ts';
import type { AccountSession } from '../../shared/account/index.ts';
import type { VaultAccess } from '../vault-authority/index.ts';
import type { VaultSync } from '../vault-sync/index.ts';
import { Backups } from './controller.ts';
import { settingTip, settingsGlyph } from '../settings-ui/index.ts';

export function startBackups(
  access: VaultAccess,
  sync: VaultSync,
  playback: VoicePlayback,
  options: {
    reminder: () => boolean;
    confirmWallet: () => void;
    profile: () => string | null;
    protectedGroups?: import('../openmls-pilot/index.ts').PilotGroups;
    protection?: BackupKeyProtection;
    protectedText?: import('../openmls-pilot/index.ts').PilotConversations;
  },
) {
  const controller = new Backups(access, sync, options.profile, {
    groups: options.protectedGroups,
    protection: options.protection,
    conversations: options.protectedText,
  });
  let mounted: HTMLElement | null = null,
    busy = false,
    armed = false,
    canceled = false;
  let running: (() => Promise<void>) | null = null;
  let status = t(
    'The full backup includes conversations, audio, images and files.',
  );
  let downloadUrl: string | null = null;
  let session: AccountSession | null = null;
  function renderDownload(): void {
    const link = mounted?.querySelector<HTMLAnchorElement>(
      '[data-backup-download]',
    );
    if (!link) return;
    link.hidden = busy || !downloadUrl;
    if (!downloadUrl) {
      link.removeAttribute('href');
      return;
    }
    link.href = downloadUrl;
    link.download = `0xDMme-backup-${new Date().toISOString().slice(0, 10)}.0xdm`;
  }
  function render(): void {
    renderDownload();
    const message = mounted?.querySelector('[data-backup-status]');
    if (message) message.textContent = status;
    mounted?.querySelectorAll<HTMLButtonElement>('button').forEach((button) => {
      button.disabled = busy && !button.hasAttribute('data-backup-cancel');
    });
    const clean = mounted?.querySelector<HTMLButtonElement>(
      '[data-backup-clean]',
    );
    if (clean) {
      clean.disabled = busy || controller.cleanupCount === 0;
      clean.textContent = armed ? t('Confirm reset') : t('Reset');
    }
    const cancel = mounted?.querySelector<HTMLElement>('[data-backup-cancel]');
    if (cancel) cancel.hidden = !busy;
  }
  function clearDownload(): void {
    if (downloadUrl) URL.revokeObjectURL(downloadUrl);
    downloadUrl = null;
  }
  async function run(work: () => Promise<void>): Promise<void> {
    if (busy) return;
    busy = true;
    running = work;
    canceled = false;
    render();
    try {
      await work();
    } catch (error: unknown) {
      // A user cancellation already set its own status; keep it.
      if (!canceled)
        status =
          error instanceof Error
            ? translatedError(error.message)
            : t('Could not complete the backup.');
    } finally {
      busy = false;
      running = null;
      render();
    }
  }
  async function save(): Promise<void> {
    clearDownload();
    armed = false;
    status = t('Preparing full backup…');
    render();
    const report = await controller.generateComplete();
    const file = controller.file;
    if (!file) throw new Error('File not completed.');
    downloadUrl = URL.createObjectURL(file);
    const link = document.createElement('a');
    link.href = downloadUrl;
    link.download = `0xDMme-backup-${new Date().toISOString().slice(0, 10)}.0xdm`;
    link.click();
    status = report.omitted.length
      ? t(
          'Backup incomplete: {0} unavailable items. Reset remains blocked; try saving again.',
          [report.omitted.length],
        )
      : t(
          'Backup prepared. Keep the file and use “Validate and import file” to check the saved copy.',
        );
  }
  async function validate(): Promise<void> {
    armed = false;
    const file =
      mounted?.querySelector<HTMLInputElement>('[data-backup-file]')
        ?.files?.[0];
    if (!file) return;
    status = t('Validating and importing encrypted history…');
    render();
    const reader = await controller.open(file);
    status = reader.complete
      ? t(
          'File intact and complete. History imported into Conversations on this device.',
        )
      : t(
          'File intact, with incomplete content. Available items were imported; reset remains blocked.',
        );
  }
  async function reset(): Promise<void> {
    if (session?.walletConfirmed !== true) {
      armed = false;
      status = t(
        'Confirm your wallet once in this session, then return to Vault to complete the reset.',
      );
      options.confirmWallet();
      return;
    }
    if (!armed) {
      armed = true;
      status = t(
        "Reset the data preserved in this backup only from your server vault? Later messages and other people's copies remain.",
      );
      return;
    }
    armed = false;
    const result = await controller.cleanup();
    status = t(
      'Vault reset: {0} MB freed. Imported history remains on this device.',
      [(result.released / 1_000_000).toFixed(2)],
    );
  }
  window.addEventListener('0xdmme-backup-progress', (event) => {
    const detail = (event as CustomEvent<{ done: number; total: number }>)
      .detail;
    status =
      detail.total > 0
        ? t('Preparing backup: {0} of {1} items.', [detail.done, detail.total])
        : t('Preparing backup: {0} items.', [detail.done]);
    render();
  });
  window.addEventListener('pagehide', () => {
    controller.cancel();
    clearDownload();
  });
  async function checkReminder(): Promise<void> {
    if (!mounted || busy || !session || !options.reminder()) return;
    await run(async () => {
      const last = await controller.reminder();
      if (last) status = last;
    });
  }
  window.addEventListener('0xdmme-profile-preferences', () => {
    void checkReminder();
  });
  return {
    leave(): void {
      mounted = null;
    },
    canActivate: () => !busy,
    setSession(next: AccountSession | null): void {
      controller.setSession(next);
      const changed =
        session?.accountId !== next?.accountId ||
        session?.deviceId !== next?.deviceId;
      session = next;
      if (!changed) {
        render();
        return;
      }
      armed = false;
      playback.close();
      clearDownload();
      render();
      void checkReminder();
    },
    mount(container: HTMLElement): void {
      mounted = container;
      container.innerHTML = t('html.eedc51d31423', [
        settingTip(
          t('Local backup'),
          t(
            "A full encrypted copy kept on your device. Importing a file adds its history to this device's conversations.",
          ),
        ),
        settingsGlyph('download'),
        settingsGlyph('upload'),
        settingsGlyph('trash'),
        settingTip(
          t('Reset vault'),
          t(
            "Available after you validate a backup file. After confirmation it removes from the server vault only what that file preserves. Later messages and other people's copies remain.",
          ),
        ),
      ]);
      container
        .querySelector('[data-backup-save]')
        ?.addEventListener('click', () => {
          void run(save);
        });
      container
        .querySelector('[data-backup-validate]')
        ?.addEventListener('click', () => {
          container
            .querySelector<HTMLInputElement>('[data-backup-file]')
            ?.click();
        });
      container
        .querySelector('[data-backup-file]')
        ?.addEventListener('change', () => {
          void run(validate);
        });
      container
        .querySelector('[data-backup-clean]')
        ?.addEventListener('click', () => {
          void run(reset);
        });
      container
        .querySelector('[data-backup-cancel]')
        ?.addEventListener('click', () => {
          canceled = true;
          status =
            running === reset
              ? t(
                  'Operation interrupted. If reset was already sent, check storage before retrying.',
                )
              : t('Operation canceled.');
          controller.cancel();
          armed = false;
          render();
        });
      render();
      void checkReminder();
    },
  };
}
export { Backups } from './controller.ts';
