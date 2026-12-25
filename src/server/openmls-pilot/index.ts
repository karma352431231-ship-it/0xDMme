import type { Pool } from 'pg';
import {
  createEphemeralLinkOperations,
  readLinkedEphemeral,
} from './ephemeral-link.ts';
import {
  createHandleLinkOperations,
  isHandleLinkOperation,
  cleanLinkedHandleGrants,
} from './handle-link-history.ts';
import {
  createGroupLinkOperations,
  isGroupLinkOperation,
} from './group-link-history.ts';
import {
  createLinkHistoryOperations,
  isLinkHistoryOperation,
} from './link-history.ts';
import {
  createHandleConversationOperations,
  isHandleConversationOperation,
} from './handle-conversation.ts';
import {
  createHandleIdentityOperations,
  isHandleIdentityOperation,
  createProtectedHandlePolicy,
} from './handle-identity.ts';
import { requireProtectedAdmission } from './protected-admission.ts';
import { admitProtectedAccount } from './protected-accounts.ts';
import type { ProtectedAccounts } from './protected-accounts.ts';
import { protectedBackupCleanup } from './direct-backup.ts';
import { createProtectedStatusAuthority } from './status-authority.ts';
import { protectedDailyActivity } from './direct-daily.ts';
import {
  AccountError,
  base64,
  keys,
  object,
  requireWalletSession,
} from '../../shared/account/index.ts';
import type { AccountSession } from '../../shared/account/index.ts';
import { eventHash } from '../../shared/devices/index.ts';
import {
  enrollmentBody,
  pilotPublicKeyBytes,
  pilotSignatureBytes,
  recoveryStatement,
} from '../../shared/openmls-pilot/index.ts';
import type {
  ContactStore,
  DeviceStore,
  AttachmentStore,
  GroupStore,
  GroupMessageStore,
  ViewOnceStore,
  DailyStore,
  StatusStore,
  MessageStore,
  BackupStore,
  SocialCryptoStore,
  SocialDmStore,
  SocialHistoryStore,
  SocialMediaStore,
} from '../database/index.ts';
import type { ObjectStore } from '../object-store/index.ts';
import { PilotStore } from './store.ts';
import {
  registerPilotArchive,
  registerPilotDevices,
  registerPilotDevicePool,
} from './device-binding.ts';
import { createProtectedDeliveryOperations } from './protected-delivery.ts';
import { createProtectedMediaReader } from './media-delivery.ts';
import { PilotProtectedDeliveryStore } from './protected-delivery-store.ts';
import { createRecoveryCodeOperations } from './recovery-code.ts';
import { createProtectedRemoval } from './removal.ts';
import { createGroupMaterial } from './group-material.ts';
import {
  createGroupStageOperations,
  isGroupStageOperation,
} from './group-stage.ts';
import { GroupStageStore } from './group-stage-store.ts';
import {
  createGroupArchiveOperations,
  isGroupArchiveOperation,
} from './group-archive.ts';
import { pilotDeviceBinding } from '../../shared/openmls-pilot/device-binding.ts';
import type {
  PilotDeviceBinding,
  PilotSignatureVerifier,
} from '../../shared/openmls-pilot/device-binding.ts';

export { everyAccount } from './protected-accounts.ts';
export type { ProtectedAccounts } from './protected-accounts.ts';

interface PilotDependencies {
  accounts: ProtectedAccounts;
  store: PilotStore;
  verify: PilotSignatureVerifier;
  recoveryDirectory: {
    contacts: Pick<ContactStore, 'withMaintenance'>;
    devices: Pick<DeviceStore, 'lockDirectories' | 'currentInTransaction'>;
  };
  protectedOperation?: (
    session: AccountSession,
    data: Record<string, unknown>,
  ) => Promise<unknown>;
  registerDevice?: (
    session: AccountSession,
    binding: PilotDeviceBinding,
  ) => Promise<{ status: string }>;
  devicePool?: ReturnType<typeof registerPilotDevicePool>;
  recoveryCode?: ReturnType<typeof createRecoveryCodeOperations>;
  groupMaterial?: ReturnType<typeof createGroupMaterial>;
  groupStage?: ReturnType<typeof createGroupStageOperations>;
  groupArchive?: ReturnType<typeof createGroupArchiveOperations>;
  handleIdentity?: ReturnType<typeof createHandleIdentityOperations>;
  handleConversation?: ReturnType<typeof createHandleConversationOperations>;
  linkHistory?: ReturnType<typeof createLinkHistoryOperations>;
  groupLink?: ReturnType<typeof createGroupLinkOperations>;
  handleLink?: ReturnType<typeof createHandleLinkOperations>;
  ephemeralLink?: ReturnType<typeof createEphemeralLinkOperations>;
}

export function createProtectedMessaging({
  accounts,
  pool,
  contacts,
  devices,
  verify,
  media,
  groups,
  groupMessages,
  viewOnce,
  daily,
  status,
  messages,
  backups,
  social,
}: {
  accounts: ProtectedAccounts;
  pool: Pool;
  contacts: ContactStore;
  devices: DeviceStore;
  verify: PilotSignatureVerifier;
  groupMessages?: Pick<
    GroupMessageStore,
    'admitProtectedIndex' | 'setProtectedAdmission'
  >;
  viewOnce?: Pick<ViewOnceStore, 'setProtectedParent' | 'setLinkedEphemerals'>;
  daily?: Pick<DailyStore, 'setProtectedDaily'>;
  status?: Pick<
    StatusStore,
    'setProtectedStatus' | 'setLinkedEphemerals' | 'withReadable'
  >;
  messages: Pick<
    MessageStore,
    'assertProtectedQuota' | 'setProtectedAdmission'
  >;
  backups?: Pick<BackupStore, 'setProtectedMessages'>;
  social?: {
    dms: SocialDmStore;
    crypto: SocialCryptoStore;
    history: SocialHistoryStore;
    media: SocialMediaStore;
  };
  groups?: Pick<
    GroupStore,
    | 'withGroupAuthority'
    | 'assertGroupControlCapacity'
    | 'writable'
    | 'announceRecipient'
    | 'setMemberAdmission'
  >;
  media?: {
    store: Pick<
      AttachmentStore,
      'admit' | 'readable' | 'markAcceptedForDeletion'
    >;
    objects: Pick<ObjectStore, 'readAttachment'>;
  };
}) {
  const store = new PilotStore(pool);
  requireProtectedAdmission(accounts, { messages, groupMessages, groups });
  registerHandlePolicies(accounts, social);

  const binding = { contacts, devices, store, verify, quota: messages };
  const groupStages = groups ? new GroupStageStore(pool, groups) : undefined;
  const protectedDelivery = new PilotProtectedDeliveryStore({
    ...binding,
    accounts,
    attachments: media?.store,
  });
  backups?.setProtectedMessages(protectedBackupCleanup(media?.store));
  registerProductAdapters({
    accounts,
    daily,
    status,
    viewOnce,
    verify,
    protectedDelivery,
  });
  return createOpenMlsPilot({
    accounts,
    store,
    verify,
    ...handleAdapters(social, accounts, {
      contacts,
      devices,
      quota: messages,
      verify,
    }),
    ephemeralLink: ephemeralAdapter({
      link: { contacts, devices, quota: messages, verify },
      groups,
      status,
      social,
    }),
    linkHistory: createLinkHistoryOperations({
      contacts,
      devices,
      quota: messages,
      verify,
    }),
    recoveryDirectory: { contacts, devices },
    registerDevice: registerPilotDevices(binding),
    devicePool: registerPilotDevicePool(binding),
    ...(groups && groupStages
      ? {
          groupMaterial: createGroupMaterial(groups, accounts),
          groupLink: createGroupLinkOperations({
            contacts,
            devices,
            quota: messages,
            verify,
            groups,
          }),
          groupStage: createGroupStageOperations({
            stages: groupStages,
            roster: store,
            verify,
          }),
          groupArchive: createGroupArchiveOperations({
            pool,
            groups,
            stages: groupStages,
            roster: store,
            verify,
            ...(groupMessages ? { index: groupMessages } : {}),
          }),
        }
      : {}),
    protectedOperation: createProtectedDeliveryOperations({
      delivery: protectedDelivery,
      ...(media
        ? { readMedia: createProtectedMediaReader({ contacts, ...media }) }
        : {}),
      store,
      verify,
      register: registerPilotArchive({
        ...binding,
        announce: async (client, accountId) => {
          await contacts.announceRecipient(client, accountId);
          await groups?.announceRecipient(client, accountId);
        },
      }),
      remove: createProtectedRemoval({
        contacts,
        devices,
        attachments: media?.store,
      }),
    }),
    recoveryCode: createRecoveryCodeOperations({
      contacts,
      devices,
      verifyIdentity: verify,
      quota: messages,
    }),
  });
}

function ephemeralAdapter(input: {
  link: import('./link-history.ts').LinkHistoryDependencies;
  groups: Parameters<typeof createProtectedMessaging>[0]['groups'];
  status: Parameters<typeof createProtectedMessaging>[0]['status'];
  social: Parameters<typeof createProtectedMessaging>[0]['social'];
}) {
  const { link, groups, status, social } = input;
  return createEphemeralLinkOperations({
    ...link,
    ...(groups ? { groups } : {}),
    ...(status ? { status } : {}),
    ...(social
      ? {
          handles: {
            ...link,
            social: social.dms,
            crypto: social.crypto,
            history: social.history,
          },
        }
      : {}),
  });
}
function registerHandlePolicies(
  accounts: ProtectedAccounts,
  social:
    { crypto: SocialCryptoStore; history: SocialHistoryStore } | undefined,
) {
  social?.crypto.setProtectedPolicy(createProtectedHandlePolicy(accounts));
  social?.history.setProtectedCleanup(cleanLinkedHandleGrants);
}
function handleAdapters(
  social:
    | {
        dms: SocialDmStore;
        crypto: SocialCryptoStore;
        history: SocialHistoryStore;
        media: SocialMediaStore;
      }
    | undefined,
  accounts: ProtectedAccounts,
  link: import('./link-history.ts').LinkHistoryDependencies,
) {
  const { verify } = link;
  return social
    ? {
        handleLink: createHandleLinkOperations({
          ...link,
          social: social.dms,
          crypto: social.crypto,
          history: social.history,
        }),
        handleConversation: createHandleConversationOperations({
          accounts,
          social: social.dms,
          crypto: social.crypto,
          history: social.history,
          media: social.media,
          verifier: verify,
        }),
        handleIdentity: createHandleIdentityOperations({
          social: social.dms,
          crypto: social.crypto,
          verifier: verify,
        }),
      }
    : {};
}
function registerProductAdapters(input: {
  accounts: ProtectedAccounts;
  daily: Pick<DailyStore, 'setProtectedDaily'> | undefined;
  status:
    Pick<StatusStore, 'setProtectedStatus' | 'setLinkedEphemerals'> | undefined;
  viewOnce:
    | Pick<ViewOnceStore, 'setProtectedParent' | 'setLinkedEphemerals'>
    | undefined;
  verify: PilotSignatureVerifier;
  protectedDelivery: PilotProtectedDeliveryStore;
}) {
  input.daily?.setProtectedDaily(protectedDailyActivity);
  input.viewOnce?.setLinkedEphemerals(readLinkedEphemeral);
  input.status?.setLinkedEphemerals(readLinkedEphemeral);
  input.status?.setProtectedStatus(
    createProtectedStatusAuthority(input.verify, input.accounts),
  );
  input.viewOnce?.setProtectedParent({
    allows: (account) => input.accounts.includes(account),
    exists: (client, target) =>
      input.protectedDelivery.onceParent(client, target),
  });
}

export function createOpenMlsPilot(dependencies: PilotDependencies) {
  return async function operate(
    session: AccountSession,
    input: unknown,
  ): Promise<unknown> {
    admitProtectedAccount(dependencies.accounts, session.accountId);
    const data = object(input);
    switch (data['operation']) {
      case 'bind-device':
        return bindDevice(dependencies.registerDevice, session, data);
      case 'start-recovery':
        requireWalletSession(session);
        keys(data, ['operation']);
        return startRecovery(dependencies, session);
      case 'enroll':
        requireWalletSession(session);
        return enroll(dependencies, session, data);
      default:
        return pilotExtension(dependencies, session, data);
    }
  };
}

function startRecovery(
  { store, recoveryDirectory }: PilotDependencies,
  session: AccountSession,
) {
  return withRecoveryDirectory(
    recoveryDirectory,
    session.accountId,
    async (client, directory) => {
      const head = await eventHash(directory);
      const attempt = await store.startRecovery(client, session, head);
      return { ...attempt, directory: head, revision: directory.revision };
    },
  );
}

function withRecoveryDirectory<T>(
  { contacts, devices }: PilotDependencies['recoveryDirectory'],
  accountId: string,
  work: (
    client: import('pg').PoolClient,
    directory: import('../../shared/devices/index.ts').DirectoryEvent,
  ) => Promise<T>,
): Promise<T> {
  return contacts.withMaintenance(async (client) => {
    await devices.lockDirectories(client, [accountId]);
    return work(client, await devices.currentInTransaction(client, accountId));
  });
}

function pilotExtension(
  dependencies: PilotDependencies,
  session: AccountSession,
  data: Record<string, unknown>,
) {
  const link = linkExtension(dependencies, session, data);
  if (link) return link;
  const handle = handleExtension(dependencies, session, data);
  if (handle) return handle;
  const account = accountExtension(dependencies, session, data);
  if (account) return account;
  const { protectedOperation } = dependencies;
  const group = groupExtension(dependencies, session, data);
  if (group) return group;
  if (protectedOperation) return protectedOperation(session, data);
  throw new AccountError(404, 'Experimental operation is unavailable.');
}

function linkExtension(
  dependencies: PilotDependencies,
  session: AccountSession,
  data: Record<string, unknown>,
) {
  if (
    dependencies.ephemeralLink &&
    (data['operation'] === 'protected-link-ephemeral-page' ||
      data['operation'] === 'protected-link-ephemeral-publish')
  )
    return dependencies.ephemeralLink(session, data);
  if (dependencies.linkHistory && isLinkHistoryOperation(data['operation']))
    return dependencies.linkHistory(session, data);
  if (dependencies.groupLink && isGroupLinkOperation(data['operation']))
    return dependencies.groupLink(session, data);
}
function accountExtension(
  dependencies: PilotDependencies,
  session: AccountSession,
  data: Record<string, unknown>,
) {
  const { recoveryCode, devicePool } = dependencies;
  if (devicePool && data['operation'] === 'device-package-pool')
    return devicePool(session, data);
  if (recoveryCode && data['operation'] === 'recovery-code-status')
    return recoveryCode.status(session, data);
  if (recoveryCode && data['operation'] === 'save-recovery-code')
    return recoveryCode.save(session, data);
}
function handleExtension(
  dependencies: PilotDependencies,
  session: AccountSession,
  data: Record<string, unknown>,
) {
  const { handleIdentity } = dependencies;
  if (dependencies.handleLink && isHandleLinkOperation(data['operation']))
    return dependencies.handleLink(session, data);
  if (
    dependencies.handleConversation &&
    isHandleConversationOperation(data['operation'])
  )
    return dependencies.handleConversation(session, data);
  if (handleIdentity && isHandleIdentityOperation(data['operation']))
    return handleIdentity(session, data);
}
function groupExtension(
  { groupMaterial, groupStage, groupArchive }: PilotDependencies,
  session: AccountSession,
  data: Record<string, unknown>,
) {
  if (groupMaterial && data['operation'] === 'group-pilot-material')
    return groupMaterial(session, data);
  if (groupStage && isGroupStageOperation(data['operation']))
    return groupStage(session, data);
  if (groupArchive && isGroupArchiveOperation(data['operation']))
    return groupArchive(session, data);
}

function bindDevice(
  register: PilotDependencies['registerDevice'],
  session: AccountSession,
  data: Record<string, unknown>,
) {
  if (!register)
    throw new AccountError(404, 'Experimental operation is unavailable.');
  keys(data, ['operation', 'binding']);
  return register(session, pilotDeviceBinding(data['binding']));
}

async function enroll(
  { store, verify, recoveryDirectory }: PilotDependencies,
  session: AccountSession,
  data: Record<string, unknown>,
): Promise<{ status: 'enrolled' }> {
  keys(data, ['operation', 'body', 'identityProof', 'deviceProof']);
  const body = enrollmentBody(data['body']);
  if (
    body.accountId !== session.accountId ||
    body.deviceId !== session.deviceId
  ) {
    throw new AccountError(403, 'Experimental recovery session mismatch.');
  }
  const { reference } = await store.capsule(session.accountId);
  if (body.capsuleId !== reference.id)
    throw new AccountError(409, 'Experimental recovery version changed.');
  const statement = recoveryStatement(body);
  if (
    !verify(
      base64(reference.identityKey, pilotPublicKeyBytes),
      statement,
      base64(data['identityProof'], pilotSignatureBytes),
    ) ||
    !verify(
      base64(body.deviceKey, pilotPublicKeyBytes),
      statement,
      base64(data['deviceProof'], pilotSignatureBytes),
    )
  ) {
    throw new AccountError(403, 'Experimental recovery proof rejected.');
  }
  await withRecoveryDirectory(
    recoveryDirectory,
    session.accountId,
    async (client, directory) => {
      await store.enroll(client, body, await eventHash(directory));
    },
  );
  return { status: 'enrolled' };
}
