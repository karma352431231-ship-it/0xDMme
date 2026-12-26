import { mentionPlainText } from '../public-mentions/index.ts';
import { webLink } from '../web-link/index.ts';
import { AccountError, keys, object, uuid } from '../account/index.ts';
import {
  communityArray,
  communityBoolean,
  communityCursor,
  communityRevision,
  communityText,
  communityMentionText,
} from '../communities/index.ts';
import { postMediaIds } from '../post-media/index.ts';
import { publicHandle, publicProfile } from '../public-profile/index.ts';
import type { PublicProfile } from '../public-profile/index.ts';
import { publicPostMedia } from '../public-media/index.ts';
import type { PublicPostMedia } from '../public-media/index.ts';
import { communityBadges } from '../community-badges/index.ts';
import type { CommunityBadge } from '../community-badges/index.ts';
export { withinPostEditWindow, postEditWindowMs } from './edit-window.ts';

export interface PostContent {
  title: string;
  text: string;
  /** Ordered community tag ids; a post needs at least one when the community offers tags. */
  tags: string[];
  media?: string[];
}
export const postTagLimit = 5;
export interface PostTag {
  id: string;
  label: string;
  active: boolean;
  revision: number;
}
export interface CommunityPost {
  /** Present only in authenticated projections for this viewer. */
  viewer?: { vote: -1 | 0 | 1; shared: boolean; saved?: boolean };
  authorBadges?: CommunityBadge[];
  id: string;
  community: string;
  author: PublicProfile | null;
  title: string;
  text: string;
  tags: PostTag[];
  createdAt: string;
  editedAt: string | null;
  revision: number;
  status: 'visible' | 'removed' | 'deleted';
  parent: string | null;
  root: string | null;
  score: number;
  replies: number;
  views?: number;
  /** Profiles currently sharing this post on their public profile. */
  shares?: number;
  media?: PublicPostMedia[];
}
export interface PostRemoval {
  id: string;
  reason: string;
  createdAt: string;
  restored: boolean;
  appeal: string | null;
  decision: string | null;
}
export interface PostState {
  shared?: boolean;
  post: CommunityPost;
  own: boolean;
  manager: boolean;
  canEdit: boolean;
  canDelete: boolean;
  content: PostContent | null;
  removal: PostRemoval | null;
  vote: PostVote;
}
export interface PostPage {
  items: CommunityPost[];
  next: string | null;
}
export interface TagPage {
  items: PostTag[];
  next: string | null;
}
export interface PrivatePostPage {
  items: PostState[];
  next: string | null;
}
export function postTime(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length !== 24 ||
    !Number.isFinite(Date.parse(value))
  )
    throw new AccountError(400, 'Invalid post time.');
  if (new Date(value).toISOString() !== value)
    throw new AccountError(400, 'Invalid post time.');
  return value;
}
export function postCursor(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || value.length !== 61)
    throw new AccountError(400, 'Invalid post cursor.');
  const [time, id] = value.split('/');
  return `${postTime(time)}/${uuid(id)}`;
}
export function postContent(value: unknown): PostContent {
  const data = object(value);
  keys(data, [
    'title',
    'text',
    'tags',
    ...(Object.hasOwn(data, 'media') ? ['media'] : []),
  ]);
  const media = Object.hasOwn(data, 'media') ? postMediaIds(data['media']) : [];
  // Titles may span lines (owner, 25/10/2026): a title-only post reads like text.
  const title = communityMentionText(data['title'], 200, true);
  return {
    title,
    // A titled post or one with media may have no text; a reply needs one of them.
    text: communityMentionText(
      data['text'],
      4000,
      media.length > 0 || title !== '',
    ),
    tags: postTagIds(data['tags']),
    ...(Object.hasOwn(data, 'media') ? { media } : {}),
  };
}
/** Distinct tag ids, at most `postTagLimit`, in the order chosen. */
export function postTagIds(value: unknown): string[] {
  const ids = communityArray(value).map((id) => uuid(id));
  if (ids.length > postTagLimit)
    throw new AccountError(400, `Choose up to ${postTagLimit} tags.`);
  if (new Set(ids).size !== ids.length)
    throw new AccountError(400, 'Duplicate tag in the post.');
  return ids;
}
/** Tags every new community starts with; managers can rename or retire them. */
export const defaultPostTags = [
  'Discussion',
  'Opinion',
  'Memes',
  'Question',
  'News',
  'Analysis',
  'Alpha',
  'Help',
  'Announcement',
  'Showcase',
  'Event',
] as const;
export type DefaultPostTag = (typeof defaultPostTags)[number];
const seededPostTags = new Map<string, DefaultPostTag>([
  ...defaultPostTags.map((tag) => [tag.toLowerCase(), tag] as const),
  // Communities created before 25/10/2026 were seeded with Portuguese labels.
  ['discuss\u00e3o', 'Discussion'],
  ['opini\u00e3o', 'Opinion'],
]);
/** The default tag a stored label names, so clients can show it in the viewer's language. */
export function defaultPostTag(label: string): DefaultPostTag | null {
  return seededPostTags.get(label.trim().toLowerCase()) ?? null;
}
/** Lowercase labels that name the same tag, including a default's older spelling. */
export function samePostTagLabels(label: string): string[] {
  const tag = defaultPostTag(label);
  if (!tag) return [label.toLowerCase()];
  return [...seededPostTags].flatMap(([stored, name]) =>
    name === tag ? [stored] : [],
  );
}
export function postTagLabel(value: unknown): string {
  const label = communityText(value, 36);
  if (/[\n\t]/u.test(label))
    throw new AccountError(400, 'The tag must be one line.');
  return label;
}
export function postTag(value: unknown): PostTag {
  const data = object(value);
  keys(data, ['id', 'label', 'active', 'revision']);
  return {
    id: uuid(data['id']),
    label: postTagLabel(data['label']),
    active: communityBoolean(data['active']),
    revision: communityRevision(data['revision']),
  };
}
function publicPostContent(data: Record<string, unknown>) {
  const author = data['author'] === null ? null : publicProfile(data['author']),
    tags = communityArray(data['tags']).map(postTag),
    title = communityMentionText(data['title'], 200, true),
    text = communityMentionText(data['text'], 4000, true),
    media = Object.hasOwn(data, 'media') ? publicPostMedia(data['media']) : [];
  if (tags.length > postTagLimit)
    throw new AccountError(400, 'Too many tags in the post.');
  const hiddenFields = [title, text, author].some(
    (field) => field !== '' && field !== null,
  );
  if (
    data['status'] !== 'visible' &&
    (hiddenFields || tags.length > 0 || media.length > 0)
  )
    throw new AccountError(400, 'Post marker contains restricted data.');
  return { author, tags, title, text, ...(media.length ? { media } : {}) };
}
function postBadgeFields(
  data: Record<string, unknown>,
  status: CommunityPost['status'],
) {
  if (!Object.hasOwn(data, 'authorBadges')) return {};
  const authorBadges = communityBadges(data['authorBadges']);
  if (status !== 'visible' && authorBadges.length)
    throw new AccountError(400, 'Post marker contains restricted badges.');
  return { authorBadges };
}
function postViewFields(data: Record<string, unknown>) {
  return {
    ...(Object.hasOwn(data, 'views')
      ? { views: postCount(data['views']) }
      : {}),
    ...(Object.hasOwn(data, 'shares')
      ? { shares: postCount(data['shares']) }
      : {}),
  };
}
function postViewerFields(
  data: Record<string, unknown>,
): Pick<CommunityPost, 'viewer'> {
  if (!Object.hasOwn(data, 'viewer')) return {};
  const viewer = object(data['viewer']);
  keys(viewer, [
    'vote',
    'shared',
    ...(Object.hasOwn(viewer, 'saved') ? ['saved'] : []),
  ]);
  return {
    viewer: {
      vote: votePosition(viewer['vote']),
      shared: communityBoolean(viewer['shared']),
      ...(Object.hasOwn(viewer, 'saved')
        ? { saved: communityBoolean(viewer['saved']) }
        : {}),
    },
  };
}
export function communityPost(value: unknown): CommunityPost {
  const data = object(value);
  keys(data, [
    'id',
    'community',
    'author',
    'title',
    'text',
    'tags',
    'createdAt',
    'editedAt',
    'revision',
    'status',
    'parent',
    'root',
    'score',
    'replies',
    ...(Object.hasOwn(data, 'authorBadges') ? ['authorBadges'] : []),
    ...(Object.hasOwn(data, 'views') ? ['views'] : []),
    ...(Object.hasOwn(data, 'shares') ? ['shares'] : []),
    ...(Object.hasOwn(data, 'media') ? ['media'] : []),
    ...(Object.hasOwn(data, 'viewer') ? ['viewer'] : []),
  ]);
  const status = data['status'];
  if (status !== 'visible' && status !== 'removed' && status !== 'deleted')
    throw new AccountError(400, 'Invalid post state.');
  return {
    id: uuid(data['id']),
    community: uuid(data['community']),
    ...publicPostContent(data),
    ...postBadgeFields(data, status),
    createdAt: postTime(data['createdAt']),
    editedAt: data['editedAt'] === null ? null : postTime(data['editedAt']),
    revision: communityRevision(data['revision']),
    status,
    ...postTree(data),
    score: postCount(data['score'], true),
    replies: postCount(data['replies']),
    ...postViewFields(data),
    ...postViewerFields(data),
  };
}
export function postPage(value: unknown): PostPage {
  const data = object(value);
  keys(data, ['items', 'next']);
  return {
    items: communityArray(data['items']).map(communityPost),
    next: postCursor(data['next']),
  };
}
export function tagPage(value: unknown): TagPage {
  const data = object(value);
  keys(data, ['items', 'next']);
  return {
    items: communityArray(data['items']).map(postTag),
    next: communityCursor(data['next']),
  };
}
export function privatePostPage(value: unknown): PrivatePostPage {
  const data = object(value);
  keys(data, ['items', 'next']);
  return {
    items: communityArray(data['items']).map(postState),
    next: postCursor(data['next']),
  };
}
function nullableText(value: unknown, maximum: number): string | null {
  return value === null ? null : communityText(value, maximum);
}
export function postRemoval(value: unknown): PostRemoval {
  const data = object(value);
  keys(data, ['id', 'reason', 'createdAt', 'restored', 'appeal', 'decision']);
  return {
    id: uuid(data['id']),
    reason: communityText(data['reason'], 1000),
    createdAt: postTime(data['createdAt']),
    restored: communityBoolean(data['restored']),
    appeal: nullableText(data['appeal'], 2000),
    decision: nullableText(data['decision'], 1000),
  };
}
export function postState(value: unknown): PostState {
  const data = object(value);
  keys(data, [
    'post',
    'own',
    'manager',
    'canEdit',
    'canDelete',
    'content',
    'removal',
    'vote',
    ...(Object.hasOwn(data, 'shared') ? ['shared'] : []),
  ]);
  const own = communityBoolean(data['own']),
    manager = communityBoolean(data['manager']);
  const content =
      data['content'] === null ? null : postContent(data['content']),
    removal = data['removal'] === null ? null : postRemoval(data['removal']);
  if (!own && !manager && (content || removal))
    throw new AccountError(400, 'Post state contains restricted data.');
  return {
    post: communityPost(data['post']),
    own,
    manager,
    canEdit: communityBoolean(data['canEdit']),
    canDelete: communityBoolean(data['canDelete']),
    content,
    removal,
    vote: postVote(data['vote']),
    ...(Object.hasOwn(data, 'shared')
      ? { shared: communityBoolean(data['shared']) }
      : {}),
  };
}
/** Links never load previews or embed external media. Only explicit HTTP(S) navigation. */
/** Post links follow the app-wide rule for clickable links. */
export function postLink(value: string): string | null {
  return webLink(value);
}

export interface PostVote {
  position: -1 | 0 | 1;
  revision: number;
}
export function votePosition(value: unknown): -1 | 0 | 1 {
  if (value !== -1 && value !== 0 && value !== 1)
    throw new AccountError(400, 'Invalid vote.');
  return value;
}
export function postCount(value: unknown, signed = false): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    (!signed && value < 0)
  )
    throw new AccountError(400, 'Invalid count.');
  return value;
}
export function postVote(value: unknown): PostVote {
  const data = object(value);
  keys(data, ['position', 'revision']);
  return {
    position: votePosition(data['position']),
    revision: postCount(data['revision']),
  };
}
function postTree(data: Record<string, unknown>) {
  const parent = communityCursor(data['parent']),
    root = communityCursor(data['root']);
  if (
    (parent === null) !== (root === null) ||
    parent === data['id'] ||
    root === data['id']
  )
    throw new AccountError(400, 'Invalid tree.');
  const tagged = Array.isArray(data['tags']) && data['tags'].length > 0;
  if (parent && (data['title'] !== '' || tagged))
    throw new AccountError(400, 'Replies do not accept a title/tag.');
  return { parent, root };
}
/**
 * What Atividade shows of a reply without opening it: the public author and
 * the start of the text. Removed or deleted replies carry no author or text.
 */
export interface ReplyPreview {
  identity?: PublicProfile | null;
  author: string | null;
  text: string;
  media: boolean;
  status: 'visible' | 'removed' | 'deleted';
  /** First public image or video of a visible reply, for its thumbnail. */
  thumbnail?: PublicPostMedia;
}
export const replyPreviewLength = 280;
/** The reader's own post or reply that a direct reply answered. */
export interface ReplyTarget {
  id: string;
  kind: 'post' | 'reply';
  /** Title first for posts; empty once hidden. */
  text: string;
  status: ReplyPreview['status'];
  thumbnail?: PublicPostMedia;
}
export interface ReplyNotification {
  kind?: 'post' | 'reply';
  reply: string;
  post: string;
  community: string;
  createdAt: string;
  read: boolean;
  preview: ReplyPreview | null;
  /** Present for a reply to the reader's content (05/11/2026). */
  target?: ReplyTarget;
}
export function replyPreview(
  post: CommunityPost | undefined,
  options: { identity?: boolean } = {},
): ReplyPreview | null {
  if (!post) return null;
  if (post.status !== 'visible')
    return { author: null, text: '', media: false, status: post.status };
  return {
    author: post.author?.handle ?? null,
    ...(options.identity ? { identity: post.author } : {}),
    text: mentionPlainText(post.text || post.title).slice(
      0,
      replyPreviewLength,
    ),
    media: !!post.media?.length,
    status: 'visible',
  };
}
/** The first public media of visible content, which notices show small. */
export function postThumbnail(post: CommunityPost): {
  thumbnail?: PublicPostMedia;
} {
  const first = post.status === 'visible' ? post.media?.[0] : undefined;
  return first ? { thumbnail: first } : {};
}
/** Hidden content never carries media; a thumbnail is one checked item. */
function parseThumbnail(
  data: Record<string, unknown>,
  status: ReplyPreview['status'],
): { thumbnail?: PublicPostMedia } {
  if (!Object.hasOwn(data, 'thumbnail')) return {};
  if (status !== 'visible')
    throw new AccountError(400, 'Invalid reply preview.');
  return { thumbnail: publicPostMedia([data['thumbnail']])[0]! };
}
/** What a notice calls a post or reply: its title, else its text. */
export function contentHeadline(post: CommunityPost): ReplyTarget {
  const visible = post.status === 'visible';
  return {
    id: post.id,
    kind: post.parent ? 'reply' : 'post',
    text: visible
      ? mentionPlainText(post.title || post.text).slice(0, replyPreviewLength)
      : '',
    status: post.status,
  };
}
function parseReplyTarget(value: unknown): ReplyTarget {
  const data = object(value);
  keys(data, [
    'id',
    'kind',
    'text',
    'status',
    ...(Object.hasOwn(data, 'thumbnail') ? ['thumbnail'] : []),
  ]);
  const status = previewStatus(data['status']),
    text = previewText(data['text']);
  if (data['kind'] !== 'post' && data['kind'] !== 'reply')
    throw new AccountError(400, 'Invalid reply preview.');
  // Hidden content never carries what it said.
  if (status !== 'visible' && text !== '')
    throw new AccountError(400, 'Invalid reply preview.');
  return {
    id: uuid(data['id']),
    kind: data['kind'],
    text,
    status,
    ...parseThumbnail(data, status),
  };
}
function previewStatus(value: unknown): ReplyPreview['status'] {
  if (value === 'visible' || value === 'removed' || value === 'deleted')
    return value;
  throw new AccountError(400, 'Invalid reply preview.');
}
function previewText(value: unknown): string {
  if (typeof value === 'string' && value.length <= replyPreviewLength)
    return value;
  throw new AccountError(400, 'Invalid reply preview.');
}
function parseReplyPreview(value: unknown): ReplyPreview | null {
  if (value === null) return null;
  const data = object(value);
  keys(data, [
    'author',
    'text',
    'media',
    'status',
    ...(Object.hasOwn(data, 'identity') ? ['identity'] : []),
    ...(Object.hasOwn(data, 'thumbnail') ? ['thumbnail'] : []),
  ]);
  const status = previewStatus(data['status']),
    text = previewText(data['text']),
    author = data['author'] === null ? null : publicHandle(data['author']);
  // Hidden replies never carry who wrote them or what they said.
  if (status !== 'visible' && (author !== null || text !== ''))
    throw new AccountError(400, 'Invalid reply preview.');
  const identity = previewIdentity(data['identity'], status, author);
  return {
    author,
    text,
    media: communityBoolean(data['media']),
    status,
    ...(Object.hasOwn(data, 'identity') ? { identity } : {}),
    ...parseThumbnail(data, status),
  };
}
function previewIdentity(
  value: unknown,
  status: ReplyPreview['status'],
  author: string | null,
): PublicProfile | null {
  if (value === undefined || value === null) return null;
  const identity = publicProfile(value);
  if (status !== 'visible' || identity.handle !== author)
    throw new AccountError(400, 'Invalid reply preview.');
  return identity;
}
export interface ReplyNotificationPage {
  items: ReplyNotification[];
  next: string | null;
}
function notificationKind(data: Record<string, unknown>): {
  kind?: 'post' | 'reply';
} {
  if (!Object.hasOwn(data, 'kind')) return {};
  const kind = data['kind'];
  if (kind !== 'post' && kind !== 'reply')
    throw new AccountError(400, 'Invalid notification type.');
  if ((kind === 'post') !== (data['post'] === data['reply']))
    throw new AccountError(400, 'Invalid notification reference.');
  return { kind };
}
export function replyNotificationPage(value: unknown): ReplyNotificationPage {
  const data = object(value);
  keys(data, ['items', 'next']);
  return {
    items: communityArray(data['items']).map((value) => {
      const row = object(value);
      keys(row, [
        'reply',
        'post',
        'community',
        'createdAt',
        'read',
        'preview',
        ...(Object.hasOwn(row, 'kind') ? ['kind'] : []),
        ...(Object.hasOwn(row, 'target') ? ['target'] : []),
      ]);
      return {
        reply: uuid(row['reply']),
        post: uuid(row['post']),
        community: uuid(row['community']),
        createdAt: postTime(row['createdAt']),
        read: communityBoolean(row['read']),
        preview: parseReplyPreview(row['preview']),
        ...notificationKind(row),
        ...(Object.hasOwn(row, 'target')
          ? { target: parseReplyTarget(row['target']) }
          : {}),
      };
    }),
    next: postCursor(data['next']),
  };
}
