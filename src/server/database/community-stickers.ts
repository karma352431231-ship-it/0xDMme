import type pg from 'pg';
import { AccountError, keys, uuid } from '../../shared/account/index.ts';
import { communityPackListLimit } from '../../shared/community-stickers/index.ts';
import type { CommunityStickerPack } from '../../shared/community-stickers/index.ts';
import { communityBoolean } from '../../shared/communities/index.ts';
import { publicStickerLimits } from '../../shared/public-stickers/index.ts';
import {
  openCommunity,
  requireCommunityManager,
} from './community-authority.ts';
import type { CommunityContext } from './community-authority.ts';
import type { ContentCapacity } from './content-capacity.ts';
import type { PublicStickers } from './public-stickers.ts';
import { assertContentCapacity } from './vault-quota.ts';

/**
 * Community sticker packs (26/12/2026). The pack references public stickers
 * that its managers own, so moderation and deletion keep their one owner. An
 * addition references the follow, so unfollowing removes it.
 */
type Reader = Pick<pg.PoolClient, 'query'>;
interface PackRow {
  community: string;
  name: string;
  manages: boolean;
  following: boolean;
  added: boolean;
}
const packColumns = `c.id AS community,c.name,
  (c.owner=$1 OR EXISTS(SELECT 1 FROM hash_talk.community_moderators m WHERE m.community_id=c.id AND m.profile_id=$1)) AS manages,
  EXISTS(SELECT 1 FROM hash_talk.community_follows f WHERE f.community_id=c.id AND f.profile_id=$1) AS following,
  EXISTS(SELECT 1 FROM hash_talk.community_sticker_adds a WHERE a.community_id=c.id AND a.profile_id=$1) AS added
  FROM hash_talk.communities c`;

async function project(
  client: Reader,
  stickers: PublicStickers,
  rows: readonly PackRow[],
): Promise<CommunityStickerPack[]> {
  const found = await client.query<{ community: string; sticker: string }>(
    'SELECT community_id AS community,sticker FROM hash_talk.community_stickers WHERE community_id=ANY($1::uuid[]) ORDER BY community_id,added_at,sticker',
    [rows.map((row) => row.community)],
  );
  const visible = await stickers.visible(
    client,
    found.rows.map((row) => row.sticker),
  );
  return rows.map((row) => {
    const all = found.rows
      .filter((item) => item.community === row.community)
      .map((item) => item.sticker);
    return {
      community: row.community,
      name: row.name,
      stickers: all.filter((id) => visible.has(id)),
      waiting: row.manages ? all.filter((id) => !visible.has(id)) : [],
      manages: row.manages,
      following: row.following,
      added: row.added,
    };
  });
}

/** One community's pack as this profile sees it. */
export async function communityPack(
  client: Reader,
  input: { stickers: PublicStickers; viewer: string; community: string },
): Promise<CommunityStickerPack> {
  const rows = await client.query<PackRow>(
    `SELECT ${packColumns} WHERE c.id=$2`,
    [input.viewer, input.community],
  );
  const pack = (await project(client, input.stickers, rows.rows))[0];
  if (!pack) throw new AccountError(404, 'Community unavailable.');
  return pack;
}
/** The packs this profile added, and those of the communities it manages. */
export async function communityPackPanel(
  client: Reader,
  input: { stickers: PublicStickers; viewer: string },
): Promise<{ items: CommunityStickerPack[] }> {
  const rows = await client.query<PackRow>(
    `SELECT ${packColumns} WHERE c.id IN (
        SELECT community_id FROM hash_talk.community_sticker_adds WHERE profile_id=$1
        UNION SELECT id FROM hash_talk.communities WHERE owner=$1
        UNION SELECT community_id FROM hash_talk.community_moderators WHERE profile_id=$1)
      ORDER BY added DESC,c.name,c.id LIMIT $2`,
    [input.viewer, communityPackListLimit],
  );
  return { items: await project(client, input.stickers, rows.rows) };
}

/** Changes to a pack; the caller holds the community row locked. */
export async function operateCommunityStickers(
  context: CommunityContext,
  operation: string,
  data: Record<string, unknown>,
  capacity: ContentCapacity,
): Promise<CommunityStickerPack> {
  if (operation === 'sticker-add') await addPack(context, data);
  else if (operation === 'sticker-include') await include(context, data);
  else if (operation === 'sticker-exclude') await exclude(context, data);
  else throw new AccountError(404, 'Invalid sticker operation.');
  await assertContentCapacity(context.client, capacity);
  return communityPack(context.client, {
    stickers: context.profiles.stickers,
    viewer: context.actor.id,
    community: context.row.id,
  });
}
async function include(
  context: CommunityContext,
  data: Record<string, unknown>,
): Promise<void> {
  keys(data, ['id', 'sticker']);
  await requireCommunityManager(context);
  openCommunity(context);
  const sticker = uuid(data['sticker']),
    { client, row } = context;
  const owned = await context.profiles.stickers.owned(
    client,
    context.actor.id,
    [sticker],
  );
  if (!owned.length) throw new AccountError(404, 'Sticker unavailable.');
  const current = await client.query<{ sticker: string }>(
    'SELECT sticker FROM hash_talk.community_stickers WHERE community_id=$1',
    [row.id],
  );
  if (current.rows.some((item) => item.sticker === sticker)) return;
  if (current.rows.length >= publicStickerLimits.perPack)
    throw new AccountError(409, 'A pack holds up to 30 stickers.');
  await client.query(
    'INSERT INTO hash_talk.community_stickers(community_id,sticker) VALUES($1,$2)',
    [row.id, sticker],
  );
}
/** Any manager removes any sticker, whoever added it. */
async function exclude(
  context: CommunityContext,
  data: Record<string, unknown>,
): Promise<void> {
  keys(data, ['id', 'sticker']);
  await requireCommunityManager(context);
  await context.client.query(
    'DELETE FROM hash_talk.community_stickers WHERE community_id=$1 AND sticker=$2',
    [context.row.id, uuid(data['sticker'])],
  );
}
async function addPack(
  context: CommunityContext,
  data: Record<string, unknown>,
): Promise<void> {
  keys(data, ['id', 'added']);
  const { client, row, actor } = context;
  if (!communityBoolean(data['added'])) {
    await client.query(
      'DELETE FROM hash_talk.community_sticker_adds WHERE community_id=$1 AND profile_id=$2',
      [row.id, actor.id],
    );
    return;
  }
  // The follow stays locked, so a concurrent unfollow cannot slip between.
  const follow = await client.query(
    'SELECT 1 FROM hash_talk.community_follows WHERE community_id=$1 AND profile_id=$2 FOR UPDATE',
    [row.id, actor.id],
  );
  if (!follow.rowCount)
    throw new AccountError(403, 'Follow the community to add its stickers.');
  const count = await client.query<{ total: string }>(
    'SELECT count(*) AS total FROM hash_talk.community_sticker_adds WHERE profile_id=$1 AND community_id<>$2',
    [actor.id, row.id],
  );
  if (Number(count.rows[0]?.total ?? 0) >= publicStickerLimits.addedPacks)
    throw new AccountError(409, 'Remove a pack before adding another.');
  await client.query(
    'INSERT INTO hash_talk.community_sticker_adds(community_id,profile_id) VALUES($1,$2) ON CONFLICT DO NOTHING',
    [row.id, actor.id],
  );
}
