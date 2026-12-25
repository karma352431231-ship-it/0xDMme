import {
  installedPilotPort,
  operatePilot,
  pageProtection,
} from '../openmls-pilot/index.ts';
import { readVerifiedDeviceDirectory } from '../devices/index.ts';
import {
  RecoveryCodeSettings,
  PilotConversations,
  PilotGroups,
  PilotStatus,
  PilotBackupProtection,
  PilotLinkHistory,
  LinkedHistorySynchronization,
  hasRecoveryMaterial,
  restoreMessaging,
} from '../openmls-pilot/index.ts';
import { withSigner } from '../vault-authority/index.ts';
import type { VaultAccess } from '../vault-authority/index.ts';

export function mountOpenMlsRecovery(
  content: HTMLElement,
  settings: RecoveryCodeSettings | undefined,
): void {
  const host = content.querySelector<HTMLElement>(
    '[data-recovery-code-settings]',
  );
  settings?.mount(host);
}

export function startOpenMlsRecovery(
  access: VaultAccess,
  confirmWallet: () => void,
) {
  const port = installedPilotPort(pageProtection());
  if (!port) return;
  const runtime = () => port.runtime();
  const conversations = new PilotConversations(port);
  conversations.preload();
  const groups = new PilotGroups(port, conversations);
  const status = new PilotStatus(port, conversations);
  const backupProtection = new PilotBackupProtection(port, conversations);
  const linkedHistory = new LinkedHistorySynchronization(
    access,
    new PilotLinkHistory(port, conversations),
  );
  const settings = new RecoveryCodeSettings(
    {
      runtime,
      withSigner: (work) => withSigner(access, work),
      operate: (authority, payload, signal) =>
        operatePilot(authority.session, payload, signal),
    },
    confirmWallet,
    {
      hasLocalMaterial: hasRecoveryMaterial,
      ready: (signal) => {
        conversations.recovery.release();
        return access.withVault(false, (authority) =>
          conversations.activate(authority, signal),
        );
      },
      restore: (session, code, signal) =>
        restoreMessaging({
          session,
          code,
          signal,
          port: {
            runtime,
            operate: operatePilot,
            directory: async (account, lifecycle) =>
              (await readVerifiedDeviceDirectory(account, [], lifecycle))
                .current,
          },
        }),
    },
  );
  return {
    settings,
    conversations,
    groups,
    status,
    backupProtection,
    linkedHistory,
  };
}
