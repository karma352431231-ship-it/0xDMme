import type { ContentCapacity } from './content-capacity.ts';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { AccountError, keys, uuid } from '../../shared/account/index.ts';
import {
  communityCursor,
  communityPageSize,
} from '../../shared/communities/index.ts';
import {
  defaultPostTag,
  defaultPostTags,
  postTagLabel,
  samePostTagLabels,
} from '../../shared/community-posts/index.ts';
import type { PostTag, TagPage } from '../../shared/community-posts/index.ts';
import { requireCommunityManager } from './community-authority.ts';
import type { CommunityContext } from './community-authority.ts';
import { assertContentCapacity } from './vault-quota.ts';

export async function seedCommunityTags(
  client: pg.PoolClient,
  community: string,
): Promise<void> {
  await client.query(
    'INSERT INTO hash_talk.community_tags(id,community_id,label) SELECT unnest($1::uuid[]),$2,unnest($3::text[])',
    [
      // Tags page by id, so sorted ids keep the defaults in their listed order.
      defaultPostTags.map(() => randomUUID()).sort(),
      community,
      [...defaultPostTags],
    ],
  );
}
export async function communityTagPage(
  client: Pick<pg.PoolClient, 'query'>,
  options: { community: string; after: string | null },
): Promise<TagPage> {
  const found = await client.query<PostTag>(
    'SELECT id,label,active,revision FROM hash_talk.community_tags WHERE community_id=$1 AND ($2::uuid IS NULL OR id>$2) AND active ORDER BY id LIMIT $3',
    [options.community, options.after, communityPageSize + 1],
  );
  const items = found.rows.slice(0, communityPageSize);
  return {
    items,
    next:
      found.rows.length > communityPageSize ? (items.at(-1)?.id ?? null) : null,
  };
}
export async function postTags(
  client: Pick<pg.PoolClient, 'query'>,
  ids: string[],
): Promise<Map<string, PostTag>> {
  const found = await client.query<PostTag>(
    'SELECT id,label,active,revision FROM hash_talk.community_tags WHERE id=ANY($1::uuid[])',
    [ids],
  );
  return new Map(found.rows.map((row) => [row.id, row]));
}
/** Every chosen tag must belong to the community and be active, unless the post already had it. */
export async function requirePostTags(
  context: CommunityContext,
  ids: readonly string[],
  previous: readonly string[] = [],
): Promise<void> {
  if (!ids.length) return;
  const found = await context.client.query<{ id: string; active: boolean }>(
    'SELECT id,active FROM hash_talk.community_tags WHERE community_id=$1 AND id=ANY($2::uuid[])',
    [context.row.id, ids],
  );
  const known = new Map(found.rows.map((row) => [row.id, row.active]));
  for (const id of ids)
    if (!known.has(id) || (!known.get(id) && !previous.includes(id)))
      throw new AccountError(400, 'Tag unavailable in this community.');
}
/**
 * A post (not a reply) needs a title, and at least one tag whenever the
 * community offers any active tag.
 */
export async function requireRootContent(
  context: CommunityContext,
  value: { title: string; tags: readonly string[] },
): Promise<void> {
  if (!value.title.trim())
    throw new AccountError(400, 'Give your post a title.');
  if (value.tags.length) return;
  const offered = await context.client.query(
    'SELECT 1 FROM hash_talk.community_tags WHERE community_id=$1 AND active LIMIT 1',
    [context.row.id],
  );
  if (offered.rows.length)
    throw new AccountError(400, 'Choose at least one tag.');
}
/** Tags after the first, per post and in order (the first lives on the post row). */
export async function postExtraTags(
  client: Pick<pg.PoolClient, 'query'>,
  posts: string[],
): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>();
  if (!posts.length) return result;
  const found = await client.query<{ post_id: string; tag_id: string }>(
    'SELECT post_id,tag_id FROM hash_talk.community_post_extra_tags WHERE post_id=ANY($1::uuid[]) ORDER BY post_id,position',
    [posts],
  );
  for (const row of found.rows)
    result.set(row.post_id, [...(result.get(row.post_id) ?? []), row.tag_id]);
  return result;
}
/** Replaces the extra tags of a post; an empty list removes them. */
export async function replaceExtraTags(
  context: CommunityContext,
  post: string,
  extras: readonly string[],
): Promise<void> {
  await context.client.query(
    'DELETE FROM hash_talk.community_post_extra_tags WHERE post_id=$1',
    [post],
  );
  if (!extras.length) return;
  await context.client.query(
    `INSERT INTO hash_talk.community_post_extra_tags(community_id,post_id,tag_id,position)
     SELECT $1,$2,tag,position FROM unnest($3::uuid[]) WITH ORDINALITY AS chosen(tag,position)`,
    [context.row.id, post, extras],
  );
}
/**
 * Managers add and remove the community's own tags. The app's default tags
 * belong to every community: they can be put back, never removed or renamed
 * (owner, 26/12/2026).
 */
export async function operatePostTag(
  context: CommunityContext,
  operation: string,
  data: Record<string, unknown>,
  capacity: ContentCapacity,
): Promise<TagPage | null> {
  await requireCommunityManager(context);
  switch (operation) {
    case 'tag-list':
      keys(data, ['id', 'after']);
      return communityTagPage(context.client, {
        community: context.row.id,
        after: communityCursor(data['after']),
      });
    case 'tag-create':
      await createTag(context, data);
      await assertContentCapacity(context.client, capacity);
      return null;
    case 'tag-remove':
      await removeTag(context, data);
      return null;
    default:
      throw new AccountError(404, 'Tag operation unavailable.');
  }
}
async function createTag(
  context: CommunityContext,
  data: Record<string, unknown>,
): Promise<void> {
  keys(data, ['id', 'tag', 'label']);
  const id = uuid(data['tag']),
    label = postTagLabel(data['label']);
  const previous = await context.client.query<{ same: boolean }>(
    'SELECT community_id=$2 AND label=$3 AS same FROM hash_talk.community_tags WHERE id=$1',
    [id, context.row.id, label],
  );
  if (previous.rows[0]) {
    if (!previous.rows[0].same)
      throw new AccountError(409, 'Tag identifier already used.');
    return;
  }
  const named = await context.client.query<PostTag>(
    'SELECT id,label,active,revision FROM hash_talk.community_tags WHERE community_id=$1 AND lower(label)=ANY($2::text[]) ORDER BY active DESC,id LIMIT 1',
    [context.row.id, samePostTagLabels(label)],
  );
  const old = named.rows[0];
  if (old?.active)
    throw new AccountError(
      409,
      'This community already has a tag with this name.',
    );
  if (old) {
    // A removed tag returns with its posts instead of gaining a twin.
    await context.client.query(
      'UPDATE hash_talk.community_tags SET active=true,label=$2,revision=revision+1 WHERE id=$1',
      [old.id, defaultPostTag(label) ? old.label : label],
    );
    return;
  }
  await context.client.query(
    'INSERT INTO hash_talk.community_tags(id,community_id,label) VALUES($1,$2,$3)',
    [id, context.row.id, label],
  );
}
/** Posts that already carry the tag keep it; new posts no longer see it. */
async function removeTag(
  context: CommunityContext,
  data: Record<string, unknown>,
): Promise<void> {
  keys(data, ['id', 'tag']);
  const id = uuid(data['tag']);
  const found = await context.client.query<PostTag>(
    'SELECT id,label,active,revision FROM hash_talk.community_tags WHERE id=$1 AND community_id=$2',
    [id, context.row.id],
  );
  const tag = found.rows[0];
  if (!tag) throw new AccountError(404, 'Tag unavailable in this community.');
  if (defaultPostTag(tag.label))
    throw new AccountError(403, 'App tags cannot be removed.');
  await context.client.query(
    'UPDATE hash_talk.community_tags SET active=false,revision=revision+1 WHERE id=$1 AND active',
    [id],
  );
}
