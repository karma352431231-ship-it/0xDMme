import type { ActivitySources, Snapshot } from './sources.ts';

type ReceiptSources = Pick<
  ActivitySources,
  | 'markRepliesRead'
  | 'markUpvotesRead'
  | 'markFollowsRead'
  | 'markMentionsRead'
  | 'markModerationRead'
>;
type Receipts = ReturnType<typeof activityReceipts>;
type Unseen = Record<keyof Receipts, string[]>;
type NoticeSnapshot = Pick<Snapshot, keyof Receipts>;

/** The read receipts of each notice kind; a missing one is an error, never a success. */
export function activityReceipts(sources: ReceiptSources) {
  return {
    replies: (ids: readonly string[]) => sources.markRepliesRead(ids),
    upvotes: async (ids: readonly string[]) => {
      if (!sources.markUpvotesRead) throw new Error('Upvote read unavailable.');
      await sources.markUpvotesRead(ids);
    },
    follows: async (ids: readonly string[]) => {
      if (!sources.markFollowsRead)
        throw new Error('Follower notice read unavailable.');
      await sources.markFollowsRead(ids);
    },
    mentions: async (ids: readonly string[]) => {
      if (!sources.markMentionsRead)
        throw new Error('Mention read unavailable.');
      await sources.markMentionsRead(ids);
    },
    moderation: async (ids: readonly string[]) => {
      await sources.markModerationRead?.(ids);
    },
  };
}

function unread<T extends { read?: boolean }>(
  items: readonly T[],
  id: (item: T) => string,
): string[] {
  return items.filter((item) => item.read !== true).map(id);
}
function unseenNotices(snapshot: NoticeSnapshot): Unseen {
  return {
    replies: unread(snapshot.replies.items, (item) => item.reply),
    upvotes: unread(snapshot.upvotes.items, (item) => item.id),
    follows: unread(snapshot.follows.items, (item) => item.id),
    mentions: unread(snapshot.mentions.items, (item) => item.id),
    moderation: unread(snapshot.moderation.items, (item) => item.id),
  };
}
export function hasUnseenNotices(snapshot: NoticeSnapshot): boolean {
  return Object.values(unseenNotices(snapshot)).some((ids) => ids.length > 0);
}

/**
 * Marks every new notice as seen (owner, 26/12/2026). Requests, invitations
 * and transfers wait for an answer and missed calls have their own Clear, so
 * none of them is touched. Every kind is tried even when another one fails.
 */
export async function markAllSeen(
  snapshot: NoticeSnapshot,
  receipts: Receipts,
): Promise<void> {
  const unseen = unseenNotices(snapshot);
  const results = await Promise.allSettled(
    (Object.keys(receipts) as (keyof Receipts)[])
      .filter((kind) => unseen[kind].length > 0)
      .map((kind) => receipts[kind](unseen[kind])),
  );
  const failed = results.find((result) => result.status === 'rejected');
  if (failed) throw failed.reason;
}
