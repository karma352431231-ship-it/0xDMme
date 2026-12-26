import { GroupViewOnceStore } from './group-view-once.ts';
import { SocialMessageDeletion } from './social-message-deletion.ts';
import { readOperationalHealth } from './operational-health.ts';
export type { OperationalDatabaseSnapshot } from './operational-health.ts';
import { DatabaseAdmission } from './admission.ts';
import { claimCommunityMediaOwner } from './community-media-owner.ts';
import { communityUploadConnections, databasePool } from './pool.ts';
export { databasePool } from './pool.ts';
export { CommunityUploadDatabase } from './community-uploads.ts';
export type { DatabaseAdmission } from './admission.ts';
export { physicalAllocationBytesSql } from './content-allocation-scopes.ts';
import type { ContentCapacity } from './content-capacity.ts';
import type { ContentWriteAllocations } from './content-write-allocations.ts';
import { createContentWriters } from './content-writers.ts';
export type {
  ContentCapacity,
  AdaptiveContentCapacity,
  CapacityClient,
} from './content-capacity.ts';
export {
  contentCapacityUnavailable,
  contentSqlTransactionBytes,
} from './content-capacity.ts';
export { readStorageReservations } from './storage-reservations.ts';
export { ContentAllocator } from './content-allocations.ts';
export type {
  ContentAllocation,
  AllocationHeadroom,
} from './content-allocations.ts';
import { MentionNotificationStore } from './mention-notifications.ts';
import { readMentionContexts } from './mention-contexts.ts';
import { GroupDailyStore } from './group-daily.ts';
import { StorageReservationStore } from './storage-reservations.ts';
export type { GroupDailyStore } from './group-daily.ts';
import { BackupStore } from './backups.ts';
import { DailyStore } from './daily.ts';
import { CallStore } from './calls.ts';
export type { CallStore, CallGate } from './calls.ts';
import { RepresentativeStore } from './representatives.ts';
export type {
  RepresentativeStore,
  CredentialReceipt,
  DomainRow,
} from './representatives.ts';
export type { DailyStore } from './daily.ts';
export type {
  PushJob,
  PushJobKey,
  PushJobCursor,
  PushJobPage,
} from './push-jobs.ts';
export type { BackupStore, ProtectedBackupCleanup } from './backups.ts';
import { AttachmentStore } from './attachments.ts';
export type { AttachmentStore } from './attachments.ts';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type pg from 'pg';
import { DatabaseChanges } from './changes.ts';
export { DatabaseChanges };
export type { CommittedChange } from './changes.ts';
import { AuthenticationStore } from './authentication.ts';
import { AccountWalletStore } from './account-wallets.ts';
export type { AccountWalletStore } from './account-wallets.ts';
import { PublicProfileStore } from './public-profile.ts';
import { ProfileSocialStore } from './profile-social.ts';
export type { ProfileSocialStore } from './profile-social.ts';
export type { PublicProfileStore } from './public-profile.ts';
import { PublicModerationStore } from './public-moderation.ts';
import type { PublicModerationAcceptedModel } from './public-moderation.ts';
export { validateModerationEvaluation } from './public-moderation.ts';
export type {
  PublicModerationStore,
  PublicModerationSubject,
  PublicModerationClaim,
  PublicModerationEvaluation,
  PublicModerationBinding,
  PublicModerationCollection,
  PublicModerationAcceptedModel,
  PublicModerationRetargeting,
} from './public-moderation.ts';
import { CommunityStore } from './communities.ts';
export type { CommunityStore } from './communities.ts';
import { CommunityPostStore } from './community-posts.ts';
import { CommunityMediaStore } from './community-media.ts';
export type { PublicModerationMediaCandidate } from './community-media.ts';
export type { CommunityMediaStore } from './community-media.ts';
export type { CommunityPostStore } from './community-posts.ts';
import { CommunityDiscoveryStore } from './community-discovery.ts';
import { CommunityRankingStore } from './community-ranking.ts';
import { CommunityViewsStore } from './community-views.ts';
import { EngagementMetricsStore } from './engagement-metrics.ts';
export type { EngagementMetricsStore } from './engagement-metrics.ts';
export type { CommunityViewsStore } from './community-views.ts';
import { WorkSignals } from './work-signals.ts';
export { CommunityRankingStore } from './community-ranking.ts';
export type { WorkSignals } from './work-signals.ts';
export type { WorkTopic } from './work-signals.ts';
export type { CommunityDiscoveryStore } from './community-discovery.ts';
import { SocialDmStore } from './social-dm.ts';
import { SocialCryptoStore } from './social-crypto.ts';
import { SocialMatrixStore } from './social-matrix.ts';
import { SocialHistoryStore } from './social-history.ts';
import { SocialMediaStore } from './social-media.ts';
export type { SocialHistoryStore, SocialSnapshot } from './social-history.ts';
export type { SocialMediaStore } from './social-media.ts';
export type { SocialDmStore, SocialContext } from './social-dm.ts';
export type { SocialCryptoStore } from './social-crypto.ts';
export type { SocialMatrixStore } from './social-matrix.ts';
import { DeviceStore } from './devices.ts';
import { VaultStore } from './vault.ts';
import { ContactStore } from './contacts.ts';
import { MessageRecoveryStore } from './message-recovery.ts';
import { MessageStore } from './messages.ts';
import { ViewOnceStore } from './view-once.ts';
import { MatrixStore } from './matrix.ts';
import { GroupStore } from './groups.ts';
import { GroupMessageStore } from './group-messages.ts';
import { GroupMediaStore } from './group-media.ts';
import { GroupRetentionStore } from './group-retention.ts';
import { ProtectedGroupDraftStore } from './protected-group-drafts.ts';
import { StatusStore } from './status.ts';
import { StatusMediaStore } from './status-media.ts';
export type { StatusStore, StatusRow } from './status.ts';
export type { StatusMediaStore } from './status-media.ts';
export type { GroupMediaStore, GroupScope } from './group-media.ts';
export type { GroupRetentionStore } from './group-retention.ts';
export type { GroupMessageStore } from './group-messages.ts';
export type { GroupStore } from './groups.ts';
export type { MatrixStore, MatrixUpload } from './matrix.ts';
export type { MessageStore, MessageSnapshot } from './messages.ts';
export type { MessageRecoveryStore } from './message-recovery.ts';
export type { ContactStore, ContactAuthority } from './contacts.ts';
export { walletHash } from './contacts.ts';
export type { VaultStore } from './vault.ts';
export type { DeviceStore, DeviceLink, DirectoryRow } from './devices.ts';
export type {
  AuthenticationStore,
  LoginChallenge,
  LoginHandoff,
} from './authentication.ts';

const migrations = [
  '001-foundation.sql',
  '002-accounts.sql',
  '003-wallet-ecosystems.sql',
  '004-devices.sql',
  '005-link-consumption.sql',
  '006-vault.sql',
  '007-used-capacity.sql',
  '008-content-usage.sql',
  '009-upload-expiry.sql',
  '010-contacts.sql',
  '011-contact-policy.sql',
  '012-message-recovery.sql',
  '013-messages.sql',
  '014-matrix-transport.sql',
  '015-message-kinds.sql',
  '016-attachments.sql',
  '017-personal-backup-cleanup.sql',
  '018-daily.sql',
  '019-linked-sessions.sql',
  '020-groups-status.sql',
  '021-group-delivery.sql',
  '022-group-media.sql',
  '023-status.sql',
  '024-group-interface.sql',
  '025-representatives.sql',
  '026-call-preference.sql',
  '027-push-controls.sql',
  '028-public-profiles.sql',
  '029-communities.sql',
  '030-community-posts.sql',
  '031-community-interactions.sql',
  '032-community-discovery.sql',
  '033-social-dm.sql',
  '034-social-dm-retention.sql',
  '035-social-block-revisions.sql',
  '036-social-history-media.sql',
  '037-community-media.sql',
  '038-public-moderation.sql',
  '039-public-avatar-moderation.sql',
  '040-community-photo-moderation.sql',
  '041-post-media-moderation.sql',
  '042-public-avatar-hashes.sql',
  '043-painted-art-policy.sql',
  '044-community-ranking.sql',
  '045-ranking-rounds.sql',
  '046-ranking-batch-accounting.sql',
  '047-ranking-cache-budget.sql',
  '048-community-post-views.sql',
  '049-maintenance-work-signals.sql',
  '050-video-post-publication-review.sql',
  '051-public-profile-social.sql',
  '052-profile-conversation-index.sql',
  '053-public-profile-descriptions.sql',
  '054-group-invitation-links.sql',
  '055-community-post-extra-tags.sql',
  '056-community-badges.sql',
  '057-community-banners.sql',
  '058-social-notifications-reports.sql',
  '059-post-sharing.sql',
  '060-public-notification-wake.sql',
  '061-social-read-receipts.sql',
  '062-discussion-engagement.sql',
  '063-public-mentions-community-names.sql',
  '064-mention-notifications.sql',
  '065-message-changes.sql',
  '066-group-message-changes.sql',
  '067-community-classification-publication-pause.sql',
  '068-public-upvotes.sql',
  '069-social-reaction-index.sql',
  '070-ranking-activity.sql',
  '071-chat-attachments-10mb.sql',
  '072-community-addresses.sql',
  '073-group-quota-accounting.sql',
  '074-personal-quota-accounting.sql',
  '075-quota-lock-order.sql',
  '076-attachment-quota-accounting.sql',
  '077-storage-reservation-accounting.sql',
  '078-storage-admission-baselines.sql',
  '079-global-statement-accounting.sql',
  '080-content-allocations.sql',
  '081-vault-allocation-accounting.sql',
  '082-vault-lifecycle-allocations.sql',
  '083-message-admission-allocations.sql',
  '084-message-read-allocations.sql',
  '085-message-removal-allocations.sql',
  '086-message-opening-allocations.sql',
  '087-personal-cleanup-allocations.sql',
  '088-cleanup-physical-credits.sql',
  '089-file-reclamation-allocations.sql',
  '090-attachment-reservation-allocations.sql',
  '091-group-media-parts.sql',
  '092-account-ranking-windows.sql',
  '093-profile-directory-orders.sql',
  '094-single-use-contact-invitations.sql',
  '095-public-post-search.sql',
  '096-message-sync-fences.sql',
  '097-community-games-topic.sql',
  '098-group-message-fences.sql',
  '099-post-share-counts.sql',
  '100-engagement-storage.sql',
  '101-engagement-domain-facts.sql',
  '102-engagement-operations.sql',
  '103-account-engagement-at-commit.sql',
  '104-profile-follow-notices.sql',
  '105-dated-profile-follows.sql',
  '106-visitor-retention.sql',
  '107-view-once-messages.sql',
  '108-group-message-actions.sql',
  '109-group-view-once.sql',
  '110-group-message-pins.sql',
  '111-conversation-notification-cursors.sql',
  '112-account-wallets.sql',
  '113-session-wallet.sql',
  '114-profile-mutes.sql',
  '115-public-stickers.sql',
  '116-post-photos-ten.sql',
  '117-video-stickers.sql',
  '118-protected-messages.sql',
  '119-dm-settings-community-stickers.sql',
];

export interface MaintenanceSnapshot {
  estimatedLiveTuples: number;
  estimatedDeadTuples: number;
  tableBytes: number;
  indexBytes: number;
  vacuumRuns: number;
  analyzeRuns: number;
  oldestTransactionSeconds: number;
  xidAge: number;
  vacuumInProgress: number;
  blocksRead: number;
  blocksHit: number;
  walBytesSinceReset: number;
  commits: number;
  rollbacks: number;
  poolConnections: number;
  poolIdle: number;
  poolWaiting: number;
}

/** Owns its schema. Other modules must use operations rather than its tables. */
export class Database {
  readonly calls: CallStore;
  private readonly pool: pg.Pool;
  private readonly contentAllocations: ContentWriteAllocations | undefined;
  private failed = false;
  readonly changes = new DatabaseChanges();
  readonly authentication: AuthenticationStore;
  readonly accountWallets: AccountWalletStore;
  readonly publicProfiles: PublicProfileStore;
  readonly profileSocial: ProfileSocialStore;
  readonly publicModeration: PublicModerationStore;
  readonly communities: CommunityStore;
  readonly communityPosts: CommunityPostStore;
  readonly communityMedia: CommunityMediaStore;
  readonly communityDiscovery: CommunityDiscoveryStore;
  readonly communityRanking: CommunityRankingStore;
  readonly communityViews: CommunityViewsStore;
  readonly engagementMetrics: EngagementMetricsStore;
  readonly workSignals: WorkSignals;
  readonly socialDm: SocialDmStore;
  readonly socialCrypto: SocialCryptoStore;
  readonly socialDeletions: SocialMessageDeletion;
  readonly socialMatrix: SocialMatrixStore;
  readonly socialHistory: SocialHistoryStore;
  readonly socialMedia: SocialMediaStore;
  readonly devices: DeviceStore;
  readonly vault: VaultStore;
  readonly contacts: ContactStore;
  readonly admission: DatabaseAdmission;
  readonly messageRecovery: MessageRecoveryStore;
  readonly messages: MessageStore;
  readonly viewOnce: ViewOnceStore;
  readonly matrix: MatrixStore;
  readonly attachments: AttachmentStore;
  readonly backups: BackupStore;
  readonly daily: DailyStore;
  readonly groups: GroupStore;
  readonly groupDaily: GroupDailyStore;
  readonly groupMessages: GroupMessageStore;
  readonly groupMedia: GroupMediaStore;
  readonly groupRetention: GroupRetentionStore;
  readonly protectedGroupDrafts: ProtectedGroupDraftStore;
  readonly statuses: StatusStore;
  readonly statusMedia: StatusMediaStore;
  readonly representatives: RepresentativeStore;
  readonly storageReservations: StorageReservationStore;

  constructor(
    connectionString: string,
    contentCapacity: ContentCapacity = 3_000_000_000,
    acceptedModels: readonly PublicModerationAcceptedModel[] = [],
    role: 'web' | 'worker' | 'web-isolated-community-uploads' = 'web',
  ) {
    this.workSignals = new WorkSignals(connectionString, this.changes);
    const writers = createContentWriters({
      connectionString,
      capacity: contentCapacity,
      role: role === 'worker' ? 'worker' : 'web',
      failed: () => {
        this.failed = true;
      },
    });
    this.contentAllocations = writers.allocations;
    const webBudget =
      role === 'web-isolated-community-uploads'
        ? 16 - communityUploadConnections
        : 16;
    this.pool = databasePool({
      connectionString,
      capacity: contentCapacity,
      // Sized with max_connections (64): web 16 including coordinator; workers 4.
      max:
        (role === 'worker' ? 4 : webBudget) - (this.contentAllocations ? 1 : 0),
    });
    this.pool.on('error', () => {
      this.failed = true;
    });
    this.storageReservations = new StorageReservationStore(this.pool);
    this.engagementMetrics = new EngagementMetricsStore(
      this.pool,
      contentCapacity,
    );
    this.authentication = new AuthenticationStore(
      this.pool,
      contentCapacity,
      this.changes,
    );
    this.accountWallets = new AccountWalletStore(this.pool);
    this.devices = new DeviceStore(this.pool, contentCapacity, this.changes);
    this.vault = new VaultStore(this.pool, contentCapacity, writers.vault);
    this.admission = new DatabaseAdmission({
      pool: this.pool,
      changes: this.changes,
      relayChanges: role === 'worker',
      allocations: this.contentAllocations,
    });
    this.contacts = new ContactStore({
      pool: this.pool,
      admission: this.admission,
      capacity: contentCapacity,
    });
    this.publicModeration = new PublicModerationStore(
      this.pool,
      contentCapacity,
      acceptedModels,
    );
    this.publicProfiles = new PublicProfileStore(
      this.pool,
      this.contacts,
      contentCapacity,
      this.publicModeration,
    );
    this.communities = new CommunityStore({
      pool: this.pool,
      authority: this.contacts,
      profiles: this.publicProfiles,
      capacity: contentCapacity,
      moderation: this.publicModeration,
    });
    this.socialDm = new SocialDmStore({
      contacts: this.contacts,
      profiles: this.publicProfiles,
      capacity: contentCapacity,
    });
    this.communities.setSocialControls(this.socialDm);
    this.socialCrypto = new SocialCryptoStore(
      this.socialDm,
      this.publicProfiles,
    );
    this.socialDeletions = new SocialMessageDeletion(
      this.socialDm,
      this.socialCrypto,
    );
    this.socialHistory = new SocialHistoryStore(
      this.socialDm,
      this.publicProfiles,
    );
    this.socialMedia = new SocialMediaStore(
      this.pool,
      this.socialDm,
      this.socialHistory,
      writers.reclamation,
    );
    this.socialCrypto.setMedia(this.socialMedia);
    this.socialMatrix = new SocialMatrixStore(this.socialDm, this.socialCrypto);
    this.viewOnce = new ViewOnceStore(
      this.contacts,
      this.socialDm,
      this.publicProfiles,
      contentCapacity,
    );
    this.communityMedia = new CommunityMediaStore(
      this.pool,
      this.communities,
      contentCapacity,
      this.publicModeration,
    );
    this.communityPosts = new CommunityPostStore({
      pool: this.pool,
      communities: this.communities,
      profiles: this.publicProfiles,
      media: this.communityMedia,
      capacity: contentCapacity,
    });
    this.publicProfiles.setMentionNotifications(
      new MentionNotificationStore(this.contacts, {
        identity: (client, account) =>
          this.publicProfiles.identity(client, account),
        actors: (client, ids) => this.publicProfiles.identities(client, ids),
        contexts: (client, viewer, rows) =>
          readMentionContexts({
            client,
            viewer,
            rows,
            profiles: this.publicProfiles,
            communities: this.communities,
            posts: this.communityPosts,
          }),
      }),
    );
    this.communityViews = new CommunityViewsStore(
      this.pool,
      this.contacts,
      contentCapacity,
    );
    this.communityRanking = new CommunityRankingStore(
      this.pool,
      contentCapacity,
      undefined,
      this.publicProfiles,
    );
    this.communityDiscovery = new CommunityDiscoveryStore({
      pool: this.pool,
      ranking: this.communityRanking,
      communities: this.communities,
      posts: (client, ids) => this.communityPosts.readMany(client, ids),
      capacity: contentCapacity,
    });
    this.profileSocial = new ProfileSocialStore({
      pool: this.pool,
      profiles: this.publicProfiles,
      communities: this.communities,
      discovery: this.communityDiscovery,
      capacity: contentCapacity,
    });
    this.representatives = new RepresentativeStore(
      this.pool,
      this.admission,
      contentCapacity,
    );
    this.daily = new DailyStore({
      pool: this.pool,
      contacts: this.contacts,
      capacity: contentCapacity,
      profiles: this.publicProfiles,
      readAllocations: writers.reads,
    });
    this.messageRecovery = new MessageRecoveryStore(
      this.contacts,
      contentCapacity,
    );
    this.calls = new CallStore(this.contacts, contentCapacity, this.daily);
    this.attachments = new AttachmentStore(
      this.pool,
      this.contacts,
      contentCapacity,
      {
        reclamation: writers.reclamation,
        reservations: writers.attachmentReservations,
      },
    );
    this.messages = new MessageStore(
      this.contacts,
      contentCapacity,
      this.attachments,
      {
        admission: writers.messages,
        removals: writers.removals,
        openings: writers.openings,
      },
    );
    this.backups = new BackupStore(this.pool, this.contacts, contentCapacity, {
      social: {
        validate: (c, account, item) =>
          this.socialHistory.validateCleanup(c, account, item),
        participants: (c, account, ids) =>
          this.socialHistory.cleanupParticipants(c, account, ids),
        clean: (c, account, item) => this.socialHistory.clean(c, account, item),
        collect: (c, id) => this.socialHistory.collect(c, id),
      },
      removals: writers.removals,
      cleanup: writers.cleanup,
      reclamation: writers.reclamation,
    });
    this.groups = new GroupStore(
      this.contacts,
      this.devices,
      contentCapacity,
      this.messageRecovery,
    );
    this.viewOnce.setGroups(
      new GroupViewOnceStore(this.groups, contentCapacity),
    );
    this.groupDaily = new GroupDailyStore(
      this.pool,
      this.groups,
      this.admission,
      contentCapacity,
    );
    this.matrix = new MatrixStore(this.contacts, contentCapacity, this.groups);
    this.groupMedia = new GroupMediaStore(
      this.pool,
      this.admission,
      this.groups,
      contentCapacity,
    );
    this.groupRetention = new GroupRetentionStore(
      this.pool,
      this.admission,
      this.groups,
      contentCapacity,
    );
    this.protectedGroupDrafts = new ProtectedGroupDraftStore(
      this.pool,
      this.groups,
    );
    this.groupMessages = new GroupMessageStore(this.contacts, this.groups, {
      devices: this.devices,
      capacity: contentCapacity,
      media: this.groupMedia,
    });
    this.statuses = new StatusStore(this.pool, this.contacts, {
      devices: this.devices,
      recovery: this.messageRecovery,
      capacity: contentCapacity,
    });
    this.statusMedia = new StatusMediaStore(
      this.pool,
      this.statuses,
      contentCapacity,
    );
  }

  async migrate(): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtext('hash-talk:migrations'))",
      );
      await client.query('CREATE SCHEMA IF NOT EXISTS hash_talk');
      await client.query(`CREATE TABLE IF NOT EXISTS hash_talk.schema_migrations (
        version integer PRIMARY KEY, checksum text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);
      for (const [offset, filename] of migrations.entries()) {
        const version = offset + 1;
        const sql = await readFile(
          new URL(`./migrations/${filename}`, import.meta.url),
          'utf8',
        );
        const checksum = createHash('sha256').update(sql).digest('hex');
        const existing = await client.query<{ checksum: string }>(
          'SELECT checksum FROM hash_talk.schema_migrations WHERE version = $1',
          [version],
        );
        if (existing.rows.length === 0) {
          await client.query(sql);
          await client.query(
            'INSERT INTO hash_talk.schema_migrations (version, checksum) VALUES ($1, $2)',
            [version, checksum],
          );
        } else if (existing.rows[0]?.checksum !== checksum) {
          throw new Error('Applied migration differs from the local version.');
        }
      }
      await client.query('COMMIT');
    } catch (error: unknown) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /** Workers cannot create or migrate schema; deployment owns that transition. */
  async verifyMigrations(): Promise<void> {
    const result = await this.pool.query<{ version: number; checksum: string }>(
      'SELECT version,checksum FROM hash_talk.schema_migrations ORDER BY version',
    );
    if (result.rows.length !== migrations.length)
      throw new Error('Incompatible worker schema.');
    for (const [offset, filename] of migrations.entries()) {
      const sql = await readFile(
        new URL(`./migrations/${filename}`, import.meta.url),
        'utf8',
      );
      if (
        result.rows[offset]?.version !== offset + 1 ||
        result.rows[offset]?.checksum !==
          createHash('sha256').update(sql).digest('hex')
      )
        throw new Error('Incompatible worker migration.');
    }
  }
  async healthy(): Promise<boolean> {
    if (this.failed) return false;
    try {
      const result = await this.pool.query<{ healthy: boolean }>(
        `SELECT count(*) = 1 AS healthy FROM hash_talk.service_metadata`,
      );
      return result.rows[0]?.healthy === true;
    } catch {
      return false;
    }
  }

  /** Startup/persistence invariant; never returned in public health responses. */
  async installationIdentity(): Promise<string> {
    const result = await this.pool.query<{ installation_id: string }>(
      'SELECT installation_id FROM hash_talk.service_metadata WHERE singleton = true',
    );
    const identity = result.rows[0]?.installation_id;
    if (!identity) throw new Error('Persistent state missing.');
    return identity;
  }

  operationalSnapshot() {
    return readOperationalHealth(this.pool, this.contentAllocations?.activity);
  }

  /** Aggregate metadata only; no SQL text, account rows, IPs or identifiers. */
  async maintenanceSnapshot(): Promise<MaintenanceSnapshot> {
    const result = await this.pool.query<
      Omit<MaintenanceSnapshot, 'poolConnections' | 'poolIdle' | 'poolWaiting'>
    >(`
      SELECT
        coalesce(sum(n_live_tup), 0)::float8 AS "estimatedLiveTuples",
        coalesce(sum(n_dead_tup), 0)::float8 AS "estimatedDeadTuples",
        coalesce(sum(pg_table_size(relid)), 0)::float8 AS "tableBytes",
        coalesce(sum(pg_indexes_size(relid)), 0)::float8 AS "indexBytes",
        coalesce(sum(vacuum_count + autovacuum_count), 0)::float8 AS "vacuumRuns",
        coalesce(sum(analyze_count + autoanalyze_count), 0)::float8 AS "analyzeRuns",
        (SELECT coalesce(max(extract(epoch FROM now() - xact_start)), 0)::float8
         FROM pg_stat_activity WHERE datname = current_database()
         AND pid <> pg_backend_pid() AND backend_type = 'client backend') AS "oldestTransactionSeconds",
        (SELECT age(datfrozenxid)::float8 FROM pg_database
         WHERE datname = current_database()) AS "xidAge",
        (SELECT count(*)::float8 FROM pg_stat_progress_vacuum
         WHERE datid = (SELECT oid FROM pg_database WHERE datname = current_database())) AS "vacuumInProgress",
        (SELECT blks_read::float8 FROM pg_stat_database
         WHERE datname = current_database()) AS "blocksRead",
        (SELECT blks_hit::float8 FROM pg_stat_database
         WHERE datname = current_database()) AS "blocksHit",
        (SELECT wal_bytes::float8 FROM pg_stat_wal) AS "walBytesSinceReset",
        (SELECT xact_commit::float8 FROM pg_stat_database
         WHERE datname = current_database()) AS "commits",
        (SELECT xact_rollback::float8 FROM pg_stat_database
         WHERE datname = current_database()) AS "rollbacks"
      FROM pg_stat_user_tables WHERE schemaname = 'hash_talk'
    `);
    const snapshot = result.rows[0];
    if (
      !snapshot ||
      Object.values(snapshot).some((value) => !Number.isFinite(value))
    )
      throw new Error('Metrics unavailable.');
    return {
      ...snapshot,
      poolConnections:
        this.pool.totalCount +
        (this.contentAllocations?.activity.connections ?? 0),
      poolIdle:
        this.pool.idleCount + (this.contentAllocations?.activity.idle ?? 0),
      poolWaiting:
        this.pool.waitingCount +
        (this.contentAllocations?.activity.waiting ?? 0),
    };
  }

  claimMediaOwner(lost: () => void): Promise<() => void> {
    return claimCommunityMediaOwner(this.pool, lost);
  }

  async close(): Promise<void> {
    await this.workSignals.close();
    await this.pool.end();
    await this.contentAllocations?.close();
  }
}

export {
  attachProtectedDirectOnce,
  attachProtectedHandleOnce,
  removeProtectedDirectOnce,
} from './view-once-protected.ts';
export type { ViewOnceStore } from './view-once.ts';

export { assertDirectRelationTarget } from './direct-message-relation.ts';
export type { RelationTarget } from './direct-message-relation.ts';

export type { ProtectedDailyActivity } from './protected-daily.ts';
export { enqueuePush } from './daily.ts';

export type { ProtectedStatusAuthority } from './protected-status.ts';

export { admitSocialAction } from './social-actions.ts';

export type {
  LinkedEphemeralLookup,
  LinkedEphemeralCopy,
} from './linked-ephemerals.ts';
