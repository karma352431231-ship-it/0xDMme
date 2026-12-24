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
  protectedHandlePolicy,
} from './handle-identity.ts';
import { protectedBackupCleanup } from './direct-backup.ts';
import { createProtectedStatusAuthority } from './status-authority.ts';
import { protectedDailyActivity } from './direct-daily.ts';
import {
  AccountError,
  base64,
  keys,
  object,
  requireWalletSession,
  uuid,
} from '../../shared/account/index.ts';
import type { AccountSession } from '../../shared/account/index.ts';
import { eventHash, fingerprint } from '../../shared/devices/index.ts';
import {
  deliveryStatement,
  enrollmentBody,
  pilotPublication,
  pilotPublicationHash,
  pilotPublicKeyBytes,
  pilotSignatureBytes,
  recoveryStatement,
} from '../../shared/openmls-pilot/index.ts';
import type { PilotSuite } from '../../shared/openmls-pilot/index.ts';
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
import { migratePilotSchema } from './schema.ts';
import { PilotDeliveryStore } from './delivery-store.ts';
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

interface PilotDependencies {
  writeSuite: PilotSuite;
  store: PilotStore;
  delivery: PilotDeliveryStore;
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

export async function openRecoveryPilot({
  pool,
  contacts,
  devices,
  verify,
  writeSuite,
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
  pool: Pool;
  contacts: ContactStore;
  devices: DeviceStore;
  verify: PilotSignatureVerifier;
  writeSuite: PilotSuite;
  groupMessages?: Pick<GroupMessageStore, 'admitProtectedIndex'>;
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
  >;
  media?: {
    store: Pick<
      AttachmentStore,
      'admit' | 'readable' | 'markAcceptedForDeletion'
    >;
    objects: Pick<ObjectStore, 'readAttachment'>;
  };
}) {
  await migratePilotSchema(pool);
  const store = new PilotStore(pool);
  registerProtectedPolicies(messages, social);

  const binding = { contacts, devices, store, verify, quota: messages };
  const groupStages = groups ? new GroupStageStore(pool, groups) : undefined;
  const protectedDelivery = new PilotProtectedDeliveryStore({
    ...binding,
    attachments: media?.store,
    quota: messages,
  });
  backups?.setProtectedMessages(protectedBackupCleanup(media?.store));
  registerProductAdapters({
    daily,
    status,
    viewOnce,
    verify,
    protectedDelivery,
  });
  return createOpenMlsPilot({
    store,
    verify,
    writeSuite,
    ...handleAdapters(social, verify, writeSuite, {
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
    delivery: new PilotDeliveryStore({
      pool,
      contacts,
      devices,
      roster: store,
    }),
    registerDevice: registerPilotDevices(binding),
    devicePool: registerPilotDevicePool(binding),
    ...(groups && groupStages
      ? {
          groupMaterial: createGroupMaterial(groups),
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
      writeSuite,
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
      writeSuite,
      quota: messages,
    }),
  });
}

function ephemeralAdapter(input: {
  link: import('./link-history.ts').LinkHistoryDependencies;
  groups: Parameters<typeof openRecoveryPilot>[0]['groups'];
  status: Parameters<typeof openRecoveryPilot>[0]['status'];
  social: Parameters<typeof openRecoveryPilot>[0]['social'];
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
function registerProtectedPolicies(
  messages: Pick<MessageStore, 'setProtectedAdmission'>,
  social:
    { crypto: SocialCryptoStore; history: SocialHistoryStore } | undefined,
) {
  messages.setProtectedAdmission(async (client, sender, recipient) => {
    const result = await client.query(
      'SELECT 1 FROM openmls_pilot.accounts WHERE account_id=ANY($1::uuid[]) AND recovery_proof IS NOT NULL LIMIT 1',
      [[sender, recipient]],
    );
    if (result.rowCount)
      throw new AccountError(409, 'Protected private messaging is required.');
  });
  social?.crypto.setProtectedPolicy(protectedHandlePolicy);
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
  verify: PilotSignatureVerifier,
  suite: PilotSuite,
  link: import('./link-history.ts').LinkHistoryDependencies,
) {
  return social
    ? {
        handleLink: createHandleLinkOperations({
          ...link,
          social: social.dms,
          crypto: social.crypto,
          history: social.history,
        }),
        handleConversation: createHandleConversationOperations({
          social: social.dms,
          crypto: social.crypto,
          history: social.history,
          media: social.media,
          verifier: verify,
          suite,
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
    createProtectedStatusAuthority(input.verify),
  );
  input.viewOnce?.setProtectedParent({
    exists: (client, target) =>
      input.protectedDelivery.onceParent(client, target),
  });
}

export function createOpenMlsPilot(dependencies: PilotDependencies) {
  const { delivery } = dependencies;
  return async function operate(
    session: AccountSession,
    input: unknown,
  ): Promise<unknown> {
    const data = object(input);
    switch (data['operation']) {
      case 'bind-device':
        return bindDevice(dependencies.registerDevice, session, data);
      case 'publish':
        return publish(dependencies, session, data);
      case 'delivery':
        keys(data, ['operation', 'id', 'directory']);
        return delivery.delivery(
          { session, directory: fingerprint(data['directory']) },
          uuid(data['id']),
        );
      case 'acknowledge':
        keys(data, ['operation', 'id', 'directory', 'hash']);
        await delivery.acknowledge(
          { session, directory: fingerprint(data['directory']) },
          uuid(data['id']),
          fingerprint(data['hash']),
        );
        return { status: 'received' };
      case 'archive':
        requireWalletSession(session);
        keys(data, ['operation', 'id']);
        return delivery.archive(session.accountId, uuid(data['id']));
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

async function publish(
  { store, delivery, verify, writeSuite }: PilotDependencies,
  session: AccountSession,
  data: Record<string, unknown>,
): Promise<{ hash: string }> {
  keys(data, ['operation', 'publication', 'signature']);
  const publication = pilotPublication(data['publication']);
  const { packet } = publication;
  if (
    packet.scope.senderAccount !== session.accountId ||
    packet.scope.senderDevice !== session.deviceId
  ) {
    throw new AccountError(403, 'Experimental sender scope mismatch.');
  }
  const senderKey = await store.deviceKey(session);
  const signature = base64(data['signature'], pilotSignatureBytes);
  const hash = await pilotPublicationHash(publication);
  if (
    !verify(
      base64(senderKey, pilotPublicKeyBytes),
      deliveryStatement(hash),
      signature,
    )
  ) {
    throw new AccountError(403, 'Experimental delivery signature rejected.');
  }
  await delivery.publish({
    authority: { session, directory: publication.senderDirectory },
    publication,
    hash,
    senderKey,
    writeSuite,
  });
  return { hash };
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
import type { Pool } from 'pg';
