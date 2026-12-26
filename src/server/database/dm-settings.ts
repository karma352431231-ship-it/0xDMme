import type pg from 'pg';
import { AccountError } from '../../shared/account/index.ts';
import type { DmSettings } from '../../shared/dm-settings/index.ts';
import type { PublicProfile } from '../../shared/public-profile/index.ts';
import type { ContentCapacity } from './content-capacity.ts';
import type { ContactAuthority, ContactStore } from './contacts.ts';
import { assertContentCapacity } from './vault-quota.ts';

type Reader = Pick<pg.PoolClient, 'query'>;
interface DmSettingsOptions {
  pool: pg.Pool;
  authority: ContactStore;
  identity: (client: pg.PoolClient, account: string) => Promise<PublicProfile>;
  capacity: ContentCapacity;
}

/**
 * Of these peers, the ones `actor` cannot write to because they refuse new
 * conversations and none exists yet. A conversation exists once either side
 * accepted a message; merely opening the chat does not count.
 */
export async function closedToNewDms(
  client: Reader,
  actor: string,
  peers: readonly string[],
): Promise<Set<string>> {
  if (!peers.length) return new Set();
  const found = await client.query<{ peer: string }>(
    `SELECT s.profile_id AS peer FROM hash_talk.public_profile_dm_settings s
      WHERE s.profile_id=ANY($2::uuid[]) AND s.closed
       AND NOT EXISTS(SELECT 1 FROM hash_talk.social_messages m WHERE m.sender=$1 AND m.recipient=s.profile_id)
       AND NOT EXISTS(SELECT 1 FROM hash_talk.social_messages m WHERE m.sender=s.profile_id AND m.recipient=$1)`,
    [actor, peers],
  );
  return new Set(found.rows.map((row) => row.peer));
}

/** The owner's choice about new handle conversations. */
export class DmSettingsStore {
  private readonly options: DmSettingsOptions;
  constructor(options: DmSettingsOptions) {
    this.options = options;
  }
  private async row(client: Reader, profile: string): Promise<DmSettings> {
    const found = await client.query<DmSettings>(
      'SELECT closed,revision FROM hash_talk.public_profile_dm_settings WHERE profile_id=$1',
      [profile],
    );
    return found.rows[0] ?? { closed: false, revision: 0 };
  }
  private withProfile<T>(
    authority: ContactAuthority,
    work: (client: pg.PoolClient, profile: string) => Promise<T>,
  ): Promise<T> {
    return this.options.authority.withMessageAuthority(
      authority,
      async (client) => {
        const profile = await this.options.identity(
          client,
          authority.session.accountId,
        );
        return work(client, profile.id);
      },
    );
  }
  /** Public: whether anyone may start a conversation with this profile. */
  async accepts(profile: string): Promise<boolean> {
    return !(await this.row(this.options.pool, profile)).closed;
  }
  state(authority: ContactAuthority): Promise<DmSettings> {
    return this.withProfile(authority, (client, profile) =>
      this.row(client, profile),
    );
  }
  replace(authority: ContactAuthority, next: DmSettings): Promise<DmSettings> {
    return this.withProfile(authority, async (client, profile) => {
      // Serializes the absent-row case, as descriptions do.
      await client.query(
        'SELECT id FROM hash_talk.public_profiles WHERE id=$1 FOR UPDATE',
        [profile],
      );
      const old = await this.row(client, profile);
      if (old.closed === next.closed) return old;
      if (old.revision !== next.revision)
        throw new AccountError(
          409,
          'This setting changed on another device. Reload before editing.',
        );
      const saved = await client.query<DmSettings>(
        `INSERT INTO hash_talk.public_profile_dm_settings(profile_id,closed) VALUES($1,$2)
          ON CONFLICT(profile_id) DO UPDATE SET closed=$2,revision=hash_talk.public_profile_dm_settings.revision+1
          RETURNING closed,revision`,
        [profile, next.closed],
      );
      await assertContentCapacity(client, this.options.capacity);
      return saved.rows[0]!;
    });
  }
  /** Whether the signed-in reader may write to `target` now. */
  reach(
    authority: ContactAuthority,
    target: string,
  ): Promise<{ allowed: boolean }> {
    return this.withProfile(authority, async (client, profile) => ({
      allowed: !(await closedToNewDms(client, profile, [target])).has(target),
    }));
  }
}
