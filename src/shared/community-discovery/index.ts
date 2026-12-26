import { rankingPeriod } from '../community-ranking/index.ts';
import { postSearchQuery } from '../post-search/index.ts';
import {
  communityTopicSelection,
  communityTopics,
} from '../community-classification/index.ts';
import type { CommunityTopic } from '../community-classification/index.ts';
import { AccountError, keys, object, uuid } from '../account/index.ts';
import {
  community,
  communityArray,
  communityBoolean,
  communityCursor,
  communityText,
} from '../communities/index.ts';
import type { Community } from '../communities/index.ts';
import { publicAvatar } from '../public-media/index.ts';
import { publicProfile } from '../public-profile/index.ts';
import type { PublicProfile } from '../public-profile/index.ts';
import {
  communityPost,
  postCount,
  postTime,
} from '../community-posts/index.ts';
import type { CommunityPost } from '../community-posts/index.ts';

export type FeedOrder = 'mixed' | 'recent' | 'votes' | 'replies';
export type DiscoveryPeriod = 'day' | 'week' | 'month' | 'all';
export type FeedScope = 'all' | 'following' | 'saved' | 'hidden';
export interface FeedFilter {
  search?: string;
  scope: FeedScope;
  order: FeedOrder;
  period: DiscoveryPeriod;
  community: string | null;
  tag: string | null;
}
export interface ExploreFilter {
  topics?: CommunityTopic[];
  order: 'size' | 'trending' | 'new';
  period: 'day' | 'week' | 'month';
}
export interface RankCursor {
  filter: string;
  anchor: string;
  rank: number;
  time: string;
  id: string;
}
export interface FeedEntry {
  activityId?: string;
  viewerVote?: -1 | 0 | 1;
  viewerShared?: boolean;
  viewerSaved?: boolean;
  share?: {
    id: string;
    createdAt: string;
    author: PublicProfile;
    own?: boolean;
  };
  ownCommunity?: boolean;
  post: CommunityPost;
  community: { id: string; name: string; avatar?: string | null };
  context?: { root: CommunityPost; parent: CommunityPost };
}
export interface FeedPage {
  items: FeedEntry[];
  next: string | null;
}
export interface ExplorePage {
  items: {
    community: Community;
    activity: number;
    participants: number;
    /** Active members in the previous window of the same length. */
    previousParticipants: number;
    upvotes: number;
    historyComplete: boolean;
    views?: number;
    shares?: number;
    comments?: number;
    /** Sent only when asked for: installed apps refuse unknown fields. */
    interactions?: number;
    /** Interactions in the previous window of the same length. */
    previousInteractions?: number;
  }[];
  generation: string;
  cutoff: string;
  expiresAt: string;
  next: string | null;
}
export interface PostPreference {
  saved: boolean;
  hidden: boolean;
  revision: number;
}

export function discoveryPeriod(value: unknown): DiscoveryPeriod {
  if (
    value !== 'day' &&
    value !== 'week' &&
    value !== 'month' &&
    value !== 'all'
  )
    throw new AccountError(400, 'Invalid period.');
  return value;
}
export function feedOrder(value: unknown): FeedOrder {
  if (
    value !== 'mixed' &&
    value !== 'recent' &&
    value !== 'votes' &&
    value !== 'replies'
  )
    throw new AccountError(400, 'Invalid ordering.');
  return value;
}
export function feedFilter(value: unknown): FeedFilter {
  const data = object(value);
  keys(data, [
    'scope',
    'order',
    'period',
    'community',
    'tag',
    ...(Object.hasOwn(data, 'search') ? ['search'] : []),
  ]);
  const scope = data['scope'];
  if (
    scope !== 'all' &&
    scope !== 'following' &&
    scope !== 'saved' &&
    scope !== 'hidden'
  )
    throw new AccountError(400, 'Invalid feed.');
  const communityId = communityCursor(data['community']),
    tag = communityCursor(data['tag']);
  if (tag && !communityId)
    throw new AccountError(400, 'Tags require a community.');
  return {
    scope,
    order: feedOrder(data['order']),
    period: discoveryPeriod(data['period']),
    community: communityId,
    tag,
    ...(postSearchQuery(data['search'])
      ? { search: postSearchQuery(data['search']) }
      : {}),
  };
}
export function exploreFilter(value: unknown): ExploreFilter {
  const data = object(value);
  keys(data, [
    'order',
    'period',
    ...(Object.hasOwn(data, 'topics') ? ['topics'] : []),
  ]);
  const order = data['order'] === 'activity' ? 'trending' : data['order'];
  if (order !== 'size' && order !== 'trending' && order !== 'new')
    throw new AccountError(400, 'Invalid classification.');
  const period = rankingPeriod(data['period']);
  const topics = communityTopicSelection(
    data['topics'] ?? [],
    communityTopics.length,
  );
  return { order, period, ...(topics.length ? { topics } : {}) };
}
export function discoveryKey(value: FeedFilter | ExploreFilter): string {
  return JSON.stringify(value);
}
export function rankCursor(value: unknown, filter?: string): RankCursor | null {
  if (value === null) return null;
  if (typeof value !== 'string' || value.length > 500)
    throw new AccountError(400, 'Invalid discovery cursor.');
  let data: Record<string, unknown>;
  try {
    data = object(JSON.parse(value));
  } catch {
    throw new AccountError(400, 'Invalid discovery cursor.');
  }
  keys(data, ['filter', 'anchor', 'rank', 'time', 'id']);
  const key = communityText(data['filter'], 240);
  if (filter !== undefined && key !== filter)
    throw new AccountError(400, 'Cursor belongs to different filters.');
  return {
    filter: key,
    anchor: postTime(data['anchor']),
    rank: postCount(data['rank'], true),
    time: postTime(data['time']),
    id: uuid(data['id']),
  };
}
export function discoveryWindow(
  period: DiscoveryPeriod,
  anchor: string,
): string | null {
  const days = { day: 1, week: 7, month: 30, all: null }[period];
  return days === null
    ? null
    : new Date(Date.parse(anchor) - days * 86_400_000).toISOString();
}
function nextCursor(value: unknown): string | null {
  rankCursor(value);
  return value as string | null;
}
export function feedPage(value: unknown): FeedPage {
  const data = object(value);
  keys(data, ['items', 'next']);
  return {
    items: communityArray(data['items']).map((value) => {
      const row = object(value),
        group = object(row['community']);
      keys(row, [
        'post',
        'community',
        ...(Object.hasOwn(row, 'context') ? ['context'] : []),
        ...(Object.hasOwn(row, 'ownCommunity') ? ['ownCommunity'] : []),
        ...[
          'activityId',
          'viewerVote',
          'viewerShared',
          'viewerSaved',
          'share',
        ].filter((key) => Object.hasOwn(row, key)),
      ]);
      keys(
        group,
        Object.hasOwn(group, 'avatar')
          ? ['id', 'name', 'avatar']
          : ['id', 'name'],
      );
      const post = communityPost(row['post']),
        id = uuid(group['id']);
      if (post.community !== id)
        throw new AccountError(400, 'Invalid feed community.');
      return {
        post,
        ...feedInteractions(row),
        ...(Object.hasOwn(row, 'ownCommunity')
          ? { ownCommunity: communityBoolean(row['ownCommunity']) }
          : {}),
        ...(Object.hasOwn(row, 'context')
          ? { context: feedContext(row['context'], post) }
          : {}),
        community: {
          id,
          name: communityText(group['name'], 100),
          avatar: publicAvatar(group['avatar'] ?? null, 'community-photo', id),
        },
      };
    }),
    next: nextCursor(data['next']),
  };
}
function feedInteractions(
  row: Record<string, unknown>,
): Pick<
  FeedEntry,
  'activityId' | 'share' | 'viewerVote' | 'viewerShared' | 'viewerSaved'
> {
  const extra: Pick<
    FeedEntry,
    'activityId' | 'share' | 'viewerVote' | 'viewerShared' | 'viewerSaved'
  > = {};
  if (Object.hasOwn(row, 'activityId'))
    extra.activityId = uuid(row['activityId']);
  if (Object.hasOwn(row, 'viewerSaved'))
    extra.viewerSaved = communityBoolean(row['viewerSaved']);
  if (Object.hasOwn(row, 'viewerShared'))
    extra.viewerShared = communityBoolean(row['viewerShared']);
  if (Object.hasOwn(row, 'viewerVote')) {
    const position = row['viewerVote'];
    if (position !== -1 && position !== 0 && position !== 1)
      throw new AccountError(400, 'Invalid vote.');
    extra.viewerVote = position;
  }
  if (Object.hasOwn(row, 'share')) {
    extra.share = feedShare(row['share']);
    if (extra.share.id !== extra.activityId)
      throw new AccountError(400, 'Invalid shared activity.');
  }
  return extra;
}
function feedShare(value: unknown): NonNullable<FeedEntry['share']> {
  const share = object(value);
  keys(share, [
    'id',
    'createdAt',
    'author',
    ...(Object.hasOwn(share, 'own') ? ['own'] : []),
  ]);
  return {
    id: uuid(share['id']),
    createdAt: postTime(share['createdAt']),
    author: publicProfile(share['author']),
    ...(Object.hasOwn(share, 'own')
      ? { own: communityBoolean(share['own']) }
      : {}),
  };
}

function feedContext(value: unknown, post: CommunityPost) {
  const data = object(value);
  keys(data, ['root', 'parent']);
  const root = communityPost(data['root']),
    parent = communityPost(data['parent']);
  if (
    root.id !== post.root ||
    parent.id !== post.parent ||
    root.community !== post.community ||
    parent.community !== post.community ||
    root.parent !== null ||
    root.status !== 'visible'
  )
    throw new AccountError(400, 'Invalid reply context.');
  return { root, parent };
}
const optionalCounts = [
  'views',
  'shares',
  'comments',
  'interactions',
  'previousInteractions',
];
export function explorePage(value: unknown): ExplorePage {
  const data = object(value);
  keys(data, ['items', 'next', 'generation', 'cutoff', 'expiresAt']);
  return {
    generation: uuid(data['generation']),
    cutoff: postTime(data['cutoff']),
    expiresAt: postTime(data['expiresAt']),
    items: communityArray(data['items']).map((value) => {
      const row = object(value);
      keys(row, [
        'community',
        'activity',
        'participants',
        'previousParticipants',
        'upvotes',
        'historyComplete',
        ...optionalCounts.filter((key) => Object.hasOwn(row, key)),
      ]);
      return {
        community: community(row['community']),
        activity: postCount(row['activity']),
        participants: postCount(row['participants']),
        previousParticipants: postCount(row['previousParticipants']),
        upvotes: postCount(row['upvotes']),
        historyComplete: communityBoolean(row['historyComplete']),
        ...Object.fromEntries(
          optionalCounts
            .filter((key) => Object.hasOwn(row, key))
            .map((key) => [key, postCount(row[key])]),
        ),
      };
    }),
    next: exploreCursor(data['next']) ? (data['next'] as string) : null,
  };
}
export function exploreCursor(
  value: unknown,
  filter?: string,
): { generation: string; rank: number; id: string; filter: string } | null {
  if (value === null) return null;
  if (typeof value !== 'string' || value.length > 500)
    throw new AccountError(400, 'Invalid ranking cursor.');
  let data: Record<string, unknown>;
  try {
    data = object(JSON.parse(value));
  } catch {
    throw new AccountError(400, 'Invalid ranking cursor.');
  }
  keys(data, ['generation', 'rank', 'id', 'filter']);
  const key = communityText(data['filter'], 240);
  if (filter !== undefined && key !== filter)
    throw new AccountError(400, 'Cursor belongs to different filters.');
  return {
    generation: uuid(data['generation']),
    rank: postCount(data['rank']),
    id: uuid(data['id']),
    filter: key,
  };
}
export function postPreference(value: unknown): PostPreference {
  const data = object(value);
  keys(data, ['saved', 'hidden', 'revision']);
  return {
    saved: communityBoolean(data['saved']),
    hidden: communityBoolean(data['hidden']),
    revision: postCount(data['revision']),
  };
}
