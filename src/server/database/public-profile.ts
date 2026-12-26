import type { ContentCapacity } from './content-capacity.ts';
import type { MentionNotificationPage } from '../../shared/mention-notifications/index.ts';
import type { MentionNotificationStore } from './mention-notifications.ts';
import { mentionQuery } from '../../shared/public-mentions/index.ts';
import { createHash, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { AccountError, encode } from '../../shared/account/index.ts';
import type { PublicProfile } from '../../shared/public-profile/index.ts';
import type { PendingPublicAvatar } from '../../shared/public-avatar/index.ts';
import { publicAvatarPath } from '../../shared/public-media/index.ts';
import type { ContactAuthority, ContactStore } from './contacts.ts';
import { assertContentCapacity } from './vault-quota.ts';
import { ProfileBanners } from './profile-banners.ts';
import { PublicStickers } from './public-stickers.ts';
import { PublicStickerPacks } from './public-sticker-packs.ts';
import { ProfileDescriptions } from './profile-descriptions.ts';
import { DmSettingsStore } from './dm-settings.ts';
import type {
  PublicModerationStore,
  PublicModerationSubject,
} from './public-moderation.ts';

interface ProfileRow {
  id: string;
  handle: string;
  revision: number;
  pendingAvatar: Buffer | null;
  pendingType: string | null;
  pendingReview: string | null;
  pendingHash: string | null;
}
const publicColumns =
  'id,handle,pending_review AS "pendingReview",pending_avatar_hash AS "pendingHash"';
const ownColumns = `${publicColumns},revision,pending_avatar AS "pendingAvatar",pending_avatar_type AS "pendingType"`;
function visible(
  row: Pick<ProfileRow, 'id' | 'handle'>,
  avatar: string | null = null,
): PublicProfile {
  return { id: row.id, handle: row.handle, avatar };
}
function own(row: ProfileRow | undefined, profile?: PublicProfile) {
  return row
    ? {
        profile: profile ?? visible(row),
        revision: row.revision,
        pendingAvatar: row.pendingAvatar
          ? { type: row.pendingType, bytes: encode(row.pendingAvatar) }
          : null,
      }
    : null;
}
function sameAvatar(
  row: ProfileRow,
  avatar: PendingPublicAvatar | null,
): boolean {
  if (row.pendingType !== (avatar?.type ?? null)) return false;
  if (row.pendingAvatar === null) return avatar === null;
  return avatar !== null && row.pendingAvatar.equals(avatar.bytes);
}
export class PublicProfileStore {
  private mentions: MentionNotificationStore | null = null;
  setMentionNotifications(store: MentionNotificationStore): void {
    this.mentions = store;
  }
  mentionOperation(
    operation: 'mention-notifications' | 'mention-notifications-read',
    authority: ContactAuthority,
    data: Record<string, unknown>,
  ): Promise<MentionNotificationPage | { saved: true }> {
    if (!this.mentions) throw new AccountError(503, 'Mentions unavailable.');
    return this.mentions.operate(operation, authority, data);
  }
  readonly banners: ProfileBanners;
  readonly descriptions: ProfileDescriptions;
  readonly dmSettings: DmSettingsStore;
  readonly stickers: PublicStickers;
  readonly stickerPacks: PublicStickerPacks;
  private readonly pool: pg.Pool;
  private readonly authority: ContactStore;
  private readonly capacity: ContentCapacity;
  private readonly moderation: PublicModerationStore;
  constructor(
    pool: pg.Pool,
    authority: ContactStore,
    capacity: ContentCapacity,
    moderation: PublicModerationStore,
  ) {
    this.pool = pool;
    this.authority = authority;
    this.capacity = capacity;
    this.moderation = moderation;
    this.banners = new ProfileBanners({
      pool,
      moderation,
      authority,
      capacity,
      identity: (client, account) => this.identity(client, account),
    });
    this.descriptions = new ProfileDescriptions({
      authority,
      capacity,
      identity: (client, account) => this.identity(client, account),
    });
    this.dmSettings = new DmSettingsStore({
      pool,
      authority,
      capacity,
      identity: (client, account) => this.identity(client, account),
    });
    this.stickers = new PublicStickers({
      pool,
      moderation,
      authority,
      capacity,
      identity: (client, account) => this.identity(client, account),
    });
    this.stickerPacks = new PublicStickerPacks({
      authority,
      capacity,
      stickers: this.stickers,
      identity: (client, account) => this.identity(client, account),
    });
  }
  async read(handle: string): Promise<PublicProfile | null> {
    const result = await this.pool.query<ProfileRow>(
      `SELECT ${publicColumns} FROM hash_talk.public_profiles WHERE handle=$1`,
      [handle],
    );
    return (await this.project(this.pool, result.rows))[0] ?? null;
  }
  async readMany(
    client: Pick<pg.PoolClient, 'query'>,
    ids: string[],
  ): Promise<PublicProfile[]> {
    if (ids.length > 24) throw new AccountError(400, 'Profile page too large.');
    const result = await client.query<ProfileRow>(
      `SELECT ${publicColumns} FROM hash_talk.public_profiles WHERE id=ANY($1::uuid[])`,
      [ids],
    );
    return this.project(client, result.rows);
  }
  async readById(id: string): Promise<PublicProfile | null> {
    const result = await this.pool.query<ProfileRow>(
      `SELECT ${publicColumns} FROM hash_talk.public_profiles WHERE id=$1`,
      [id],
    );
    return (await this.project(this.pool, result.rows))[0] ?? null;
  }
  async suggestions(value: string): Promise<PublicProfile[]> {
    const query = mentionQuery(value).replace(/[\\%_]/gu, '\\$&') + '%';
    const result = await this.pool.query<ProfileRow>(
      `SELECT ${publicColumns} FROM hash_talk.public_profiles WHERE handle LIKE $1 ORDER BY handle LIMIT 8`,
      [query],
    );
    return this.project(this.pool, result.rows);
  }
  private async project(
    client: Pick<pg.PoolClient, 'query'>,
    rows: ProfileRow[],
  ): Promise<PublicProfile[]> {
    const released = await this.moderation.released(
      client,
      rows.flatMap((row) => (row.pendingReview ? [row.pendingReview] : [])),
    );
    return rows.map((row) => {
      const subject = row.pendingReview
        ? released.get(row.pendingReview)
        : null;
      const approved =
        subject?.kind === 'avatar' &&
        subject.target === row.id &&
        subject.owner === row.id &&
        subject.contentHash === row.pendingHash;
      return visible(
        row,
        approved && row.pendingReview
          ? publicAvatarPath('avatar', row.id, row.pendingReview)
          : null,
      );
    });
  }
  /** Public identity contract for coordinated social admissions; no private fields. */
  async identity(
    client: pg.PoolClient,
    account: string,
  ): Promise<PublicProfile> {
    const profile = await this.identityOrNull(client, account);
    if (!profile)
      throw new AccountError(
        403,
        'Create your public profile in Profile before participating.',
      );
    return profile;
  }
  /** Authenticated public readers need not create a social identity. */
  async identityOrNull(
    client: pg.PoolClient,
    account: string,
  ): Promise<PublicProfile | null> {
    const result = await client.query<ProfileRow>(
      `SELECT ${publicColumns} FROM hash_talk.public_profiles WHERE account_id=$1`,
      [account],
    );
    return (await this.project(client, result.rows))[0] ?? null;
  }
  async identities(
    client: Pick<pg.PoolClient, 'query'>,
    ids: string[],
  ): Promise<Map<string, PublicProfile>> {
    const result = await client.query<ProfileRow>(
      `SELECT ${publicColumns} FROM hash_talk.public_profiles WHERE id=ANY($1::uuid[])`,
      [ids],
    );
    return new Map(
      (await this.project(client, result.rows)).map((profile) => [
        profile.id,
        profile,
      ]),
    );
  }
  /** Internal coordination only; callers must never include this account in social responses. */
  async accountFor(client: pg.PoolClient, profile: string): Promise<string> {
    const result = await client.query<{ account_id: string }>(
      'SELECT account_id FROM hash_talk.public_profiles WHERE id=$1',
      [profile],
    );
    const account = result.rows[0]?.account_id;
    if (!account) throw new AccountError(404, 'Public profile unavailable.');
    return account;
  }
  /** Bounded internal routing only; never expose wallet-account mappings in social responses. */
  async accountsFor(
    client: pg.PoolClient,
    profiles: string[],
  ): Promise<Map<string, string>> {
    const result = await client.query<{ id: string; account_id: string }>(
      'SELECT id,account_id FROM hash_talk.public_profiles WHERE id=ANY($1::uuid[])',
      [profiles],
    );
    return new Map(result.rows.map((row) => [row.id, row.account_id]));
  }
  private async view(client: pg.PoolClient, row: ProfileRow | undefined) {
    if (!row) return null;
    const retained =
      row.pendingReview &&
      (await this.moderation.retained(client, row.pendingReview));
    const profile = (await this.project(client, [row]))[0]!;
    return own(
      retained ? row : { ...row, pendingAvatar: null, pendingType: null },
      profile,
    );
  }
  async state(authority: ContactAuthority) {
    return this.authority.withMessageAuthority(authority, async (client) => {
      const result = await client.query<ProfileRow>(
        `SELECT ${ownColumns} FROM hash_talk.public_profiles WHERE account_id=$1`,
        [authority.session.accountId],
      );
      return this.view(client, result.rows[0]);
    });
  }
  async create(authority: ContactAuthority, handle: string) {
    return this.authority.withMessageAuthority(authority, async (client) => {
      const account = authority.session.accountId;
      const previous = await client.query<ProfileRow>(
        `SELECT ${ownColumns} FROM hash_talk.public_profiles WHERE account_id=$1`,
        [account],
      );
      if (previous.rows[0]) {
        if (previous.rows[0].handle !== handle)
          throw new AccountError(
            409,
            'Your handle has already been created and is fixed.',
          );
        return this.view(client, previous.rows[0]);
      }
      const result = await client.query<ProfileRow>(
        `INSERT INTO hash_talk.public_profiles(id,account_id,handle) VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING ${ownColumns}`,
        [randomUUID(), account, handle],
      );
      if (!result.rows[0])
        throw new AccountError(
          409,
          'This handle is already in use. Choose another.',
        );
      await assertContentCapacity(client, this.capacity);
      return this.view(client, result.rows[0]);
    });
  }
  async avatar(
    authority: ContactAuthority,
    revision: number,
    avatar: PendingPublicAvatar | null,
  ) {
    const bytes = avatar ? Buffer.from(avatar.bytes) : null;
    const type = avatar?.type ?? null;
    return this.authority.withMessageAuthority(authority, async (client) => {
      const account = authority.session.accountId;
      const current = await client.query<ProfileRow>(
        `SELECT ${ownColumns} FROM hash_talk.public_profiles WHERE account_id=$1 FOR UPDATE`,
        [account],
      );
      const old = current.rows[0];
      if (!old)
        throw new AccountError(404, 'Create your public profile first.');
      if (sameAvatar(old, avatar)) return this.view(client, old);
      if (old.revision !== revision)
        throw new AccountError(
          409,
          'Profile changed on another device. Reload before editing.',
        );
      if (old.pendingReview)
        await this.moderation.remove(client, old.pendingReview);
      let updated: ProfileRow | undefined;
      const persist = async (review: string | null) => {
        const result = await client.query<ProfileRow>(
          `UPDATE hash_talk.public_profiles SET pending_avatar=$2,pending_avatar_type=$3,pending_review=$4,revision=revision+1 WHERE account_id=$1 RETURNING ${ownColumns}`,
          [account, bytes, type, review],
        );
        updated = result.rows[0];
      };
      if (bytes)
        await this.moderation.enqueue(
          client,
          {
            owner: old.id,
            target: old.id,
            kind: 'avatar',
            contentHash: createHash('sha256').update(bytes).digest('hex'),
          },
          persist,
        );
      else await persist(null);
      if (!updated) throw new Error('Avatar was not persisted.');
      return this.view(client, updated);
    });
  }
  /** Signed author operations use the current public identity, never a supplied owner ID. */
  async moderationNotices(authority: ContactAuthority, after: string | null) {
    return this.authority.withMessageAuthority(authority, async (client) => {
      const profile = await this.identity(client, authority.session.accountId);
      return this.moderation.notices(client, profile.id, after);
    });
  }
  async moderationDetails(authority: ContactAuthority, id: string) {
    return this.authority.withMessageAuthority(authority, async (client) => {
      const profile = await this.identity(client, authority.session.accountId);
      return this.moderation.details(client, profile.id, id);
    });
  }
  async moderationOwnerSubject(authority: ContactAuthority, id: string) {
    return this.authority.withMessageAuthority(authority, async (client) => {
      const profile = await this.identity(client, authority.session.accountId);
      return this.moderation.ownerSubject(client, profile.id, id);
    });
  }
  async moderationAppeal(
    authority: ContactAuthority,
    input: { id: string; reason: string },
  ) {
    return this.authority.withMessageAuthority(authority, async (client) => {
      const profile = await this.identity(client, authority.session.accountId);
      return this.moderation.appeal(client, { ...input, owner: profile.id });
    });
  }
  /** Internal byte-owner contract; callers must authorize the subject before exposing bytes. */
  /**
   * The image the approved one-frame scanner checks. Its pipeline identity
   * (scanner.ts, configured-runner.ts) is unchanged, so an animated sticker is
   * not offered to it: scanning GIF stickers needs a reviewed pipeline revision
   * before automatic moderation resumes (24/11/2026).
   */
  async moderationCandidate(
    job: PublicModerationSubject,
  ): Promise<PendingPublicAvatar | null> {
    if (job.kind !== 'sticker') return this.profileCandidate(job);
    const sticker = await this.stickers.candidate(job);
    return sticker?.type === 'image/png'
      ? { type: sticker.type, bytes: sticker.bytes }
      : null;
  }
  private async profileCandidate(
    job: PublicModerationSubject,
  ): Promise<PendingPublicAvatar | null> {
    if (job.kind === 'profile-banner') return this.banners.candidate(job);
    if (job.kind !== 'avatar' || job.target !== job.owner) return null;
    const result = await this.pool.query<ProfileRow>(
      `SELECT ${ownColumns} FROM hash_talk.public_profiles WHERE id=$1 AND pending_review=$2`,
      [job.target, job.id],
    );
    const row = result.rows[0];
    if (
      !row?.pendingAvatar ||
      createHash('sha256').update(row.pendingAvatar).digest('hex') !==
        job.contentHash
    )
      return null;
    if (row.pendingType !== 'image/png' && row.pendingType !== 'image/jpeg')
      throw new Error('Invalid public candidate type.');
    return { type: row.pendingType, bytes: new Uint8Array(row.pendingAvatar) };
  }
  /** A known URI is not authorization: match accepted review, current target and bytes again. */
  async releasedAvatar(
    target: string,
    review: string,
  ): Promise<PendingPublicAvatar | null> {
    const subject = (await this.moderation.released(this.pool, [review])).get(
      review,
    );
    if (!subject || subject.kind !== 'avatar' || subject.target !== target)
      return null;
    return this.profileCandidate(subject);
  }
  releasedBanner(target: string, review: string) {
    return this.banners.released(target, review);
  }
  /** Lock order matches avatar replacement: target first, review second. */
  async bindPolicy(client: pg.PoolClient, job: PublicModerationSubject) {
    if (job.kind === 'profile-banner')
      return this.banners.bindPolicy(client, job);
    if (job.kind === 'sticker') return this.stickers.bindPolicy(client, job);
    if (job.kind !== 'avatar' || job.target !== job.owner) return null;
    const found = await client.query<ProfileRow>(
      `SELECT ${publicColumns} FROM hash_talk.public_profiles WHERE id=$1 FOR UPDATE`,
      [job.target],
    );
    const row = found.rows[0];
    if (
      !row ||
      row.pendingReview !== job.id ||
      row.pendingHash !== job.contentHash
    )
      return null;
    return async (review: string) => {
      await client.query(
        'UPDATE hash_talk.public_profiles SET pending_review=$2,revision=revision+1 WHERE id=$1',
        [job.target, review],
      );
    };
  }
  async bindModeration(client: pg.PoolClient, job: PublicModerationSubject) {
    if (job.kind === 'profile-banner') return this.banners.bind(client, job);
    if (job.kind === 'sticker') return this.stickers.bind(client, job);
    if (job.kind !== 'avatar' || job.target !== job.owner) return null;
    const result = await client.query<ProfileRow>(
      `SELECT ${ownColumns} FROM hash_talk.public_profiles WHERE id=$1 FOR UPDATE`,
      [job.target],
    );
    const row = result.rows[0];
    if (
      !row?.pendingAvatar ||
      row.pendingReview !== job.id ||
      createHash('sha256').update(row.pendingAvatar).digest('hex') !==
        job.contentHash
    )
      return null;
    // Publication projection remains closed until the validated scanner is integrated.
    return async () => {
      await client.query(
        'UPDATE hash_talk.public_profiles SET revision=revision+1 WHERE id=$1',
        [job.target],
      );
    };
  }
  private async bindCollection(
    client: pg.PoolClient,
    review: PublicModerationSubject,
  ) {
    if (review.kind !== 'avatar' || review.target !== review.owner) return null;
    const found = await client.query<{ pending_review: string | null }>(
      'SELECT pending_review FROM hash_talk.public_profiles WHERE id=$1 FOR UPDATE',
      [review.target],
    );
    if (found.rows[0]?.pending_review !== review.id) return null;
    return async () => {
      await client.query(
        'UPDATE hash_talk.public_profiles SET pending_avatar=NULL,pending_avatar_type=NULL,pending_review=NULL,revision=revision+1 WHERE id=$1 AND pending_review=$2',
        [review.target, review.id],
      );
    };
  }
  async collectModeration(signal: AbortSignal): Promise<number> {
    const banners =
      (await this.banners.collect(signal)) +
      (await this.stickers.collect(signal));
    await this.moderation.expired('avatar');
    const reviews = await this.moderation.discarding('avatar');
    for (const review of reviews) {
      if (signal.aborted) return 0;
      await this.moderation.collect(review.id, (client, subject) =>
        this.bindCollection(client, subject),
      );
    }
    return reviews.length + banners;
  }
  async nextModerationCollection(): Promise<number | null> {
    const next = await Promise.all([
      this.moderation.nextCollection('avatar'),
      this.banners.nextCollection(),
      this.stickers.nextCollection(),
    ]);
    const times = next.filter((time): time is number => time !== null);
    return times.length ? Math.min(...times) : null;
  }
}
