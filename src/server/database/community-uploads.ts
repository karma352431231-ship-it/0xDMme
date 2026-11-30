import type pg from 'pg';
import { automaticPublicModeration } from '../../shared/public-moderation/index.ts';
import { DatabaseAdmission } from './admission.ts';
import { AuthenticationStore } from './authentication.ts';
import { claimCommunityMediaOwner } from './community-media-owner.ts';
import { CommunityMediaStore } from './community-media.ts';
import { CommunityStore } from './communities.ts';
import { ContactStore } from './contacts.ts';
import type { ContentCapacity } from './content-capacity.ts';
import { DeviceStore } from './devices.ts';
import { communityUploadConnections, databasePool } from './pool.ts';
import { PublicModerationStore } from './public-moderation.ts';
import type { PublicModerationAcceptedModel } from './public-moderation.ts';
import { PublicProfileStore } from './public-profile.ts';

/** SQL dependencies for signed community media requests on a separate pool. */
export class CommunityUploadDatabase {
  readonly authentication: AuthenticationStore;
  readonly devices: DeviceStore;
  readonly communities: CommunityStore;
  readonly media: CommunityMediaStore;
  private readonly pool: pg.Pool;

  constructor(
    connectionString: string,
    capacity: ContentCapacity,
    acceptedModels: readonly PublicModerationAcceptedModel[] = [],
  ) {
    const pool = databasePool({
      connectionString,
      capacity,
      max: communityUploadConnections,
    });
    this.pool = pool;
    pool.on('error', () => {
      process.stderr.write(
        'Idle community upload database connection failed.\n',
      );
    });
    this.authentication = new AuthenticationStore(pool, capacity);
    this.devices = new DeviceStore(pool, capacity);
    const admission = new DatabaseAdmission({
      pool,
      relayChanges: false,
      allocations: undefined,
    });
    const contacts = new ContactStore({ pool, admission, capacity });
    const moderation = new PublicModerationStore(
      pool,
      capacity,
      acceptedModels,
    );
    if (!automaticPublicModeration) moderation.pauseAutomaticModeration();
    const profiles = new PublicProfileStore(
      pool,
      contacts,
      capacity,
      moderation,
    );
    this.communities = new CommunityStore({
      pool,
      authority: contacts,
      profiles,
      capacity,
      moderation,
    });
    this.media = new CommunityMediaStore(
      pool,
      this.communities,
      capacity,
      moderation,
    );
  }

  claimMediaOwner(lost: () => void): Promise<() => void> {
    return claimCommunityMediaOwner(this.pool, lost);
  }

  async healthy(): Promise<boolean> {
    try {
      const result = await this.pool.query<{ healthy: boolean }>(
        'SELECT count(*) = 1 AS healthy FROM hash_talk.service_metadata',
      );
      return result.rows[0]?.healthy === true;
    } catch {
      return false;
    }
  }

  close(): Promise<void> {
    return this.pool.end();
  }
}
