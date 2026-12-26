import { t, currentLanguage } from '../../shared/i18n/index.ts';
import { communityFollowers } from '../../shared/community-followers/index.ts';
import type {
  CommunityFollowerTab,
  CommunityFollowers,
} from '../../shared/community-followers/index.ts';
import { showPublicAvatar } from '../public-media/index.ts';
import type { Communities } from './controller.ts';
import { communityRead } from './controller.ts';
import { communityElement as el } from './elements.ts';
export interface FollowersAccess {
  id: string;
  signedIn: boolean;
  controller: Pick<Communities, 'request'>;
  signal: AbortSignal;
}
/** One page of a list; only the public ones exist without a session. */
export async function readFollowers(
  input: FollowersAccess,
  kind: CommunityFollowerTab,
  after: string | null,
): Promise<CommunityFollowers> {
  return communityFollowers(
    input.signedIn
      ? await input.controller.request('followers-page', {
          id: input.id,
          tab: kind,
          after,
        })
      : await communityRead(
          `/api/communities/${input.id}/followers?tab=${kind}${after ? `&after=${encodeURIComponent(after)}` : ''}`,
          input.signal,
        ),
  );
}
/** The photo, or the first letters of the name; the name itself is beside it. */
export function followerAvatar(
  profile: CommunityFollowers['items'][number],
  signal: AbortSignal,
): HTMLElement {
  const avatar = el(
    'span',
    profile.handle.slice(0, 2).toUpperCase(),
    'community-follower-avatar',
  );
  avatar.setAttribute('aria-hidden', 'true');
  if (profile.avatar) {
    avatar.textContent = '';
    showPublicAvatar(avatar, {
      kind: 'avatar',
      target: profile.id,
      reference: profile.avatar,
      signal,
    });
  }
  return avatar;
}
/**
 * “Followed by @a, @b and N others you follow”, as social networks phrase it:
 * up to two names, then how many other profiles the reader follows.
 */
export function knownFollowersText(page: CommunityFollowers): string {
  const names = page.items.slice(0, 2).map((profile) => `@${profile.handle}`);
  const rest = page.total - names.length;
  if (rest > 0)
    return t('Followed by {0} and {1} more you follow', [
      names.join(', '),
      rest.toLocaleString(currentLanguage()),
    ]);
  return t('Followed by {0}', [
    new Intl.ListFormat(currentLanguage()).format(names),
  ]);
}
/** Overlapping photos and the sentence, one link to the followers page. */
function knownFollowers(
  host: HTMLElement,
  page: CommunityFollowers,
  input: FollowersAccess,
): void {
  const link = el('a', '', 'community-known-link');
  link.href = `#communities?id=${input.id}&view=followers&tab=known`;
  const stack = el('span', '', 'community-known-stack');
  stack.append(
    ...page.items
      .slice(0, 3)
      .map((profile) => followerAvatar(profile, input.signal)),
  );
  const text = knownFollowersText(page);
  // The line may cut the sentence short; the whole of it stays available.
  link.title = text;
  link.append(stack, el('span', text, 'community-known-text'));
  host.append(link);
}
/** The follower count, which opens the community's own followers page. */
export function communityFollowerCount(input: {
  id: string;
  total: number;
}): HTMLAnchorElement {
  const count = el('a', '', 'community-followers-link');
  count.append(
    el('strong', input.total.toLocaleString(currentLanguage())),
    el('span', ` ${input.total === 1 ? t('follower') : t('followers')}`),
  );
  count.href = `#communities?id=${input.id}&view=followers`;
  return count;
}
/**
 * Profiles in common for signed-in readers, on their own line below the
 * community description; the line stays empty (and hidden) without any.
 */
export function mountKnownFollowers(
  host: HTMLElement,
  input: FollowersAccess,
): void {
  const preview = el('div', '', 'community-known-followers');
  host.append(preview);
  void readFollowers(input, 'known', null)
    .then((page) => {
      if (input.signal.aborted || !preview.isConnected || !page.items.length)
        return;
      knownFollowers(preview, page, input);
    })
    .catch(() => {
      if (!input.signal.aborted)
        preview.textContent = t('Mutual profiles currently unavailable.');
    });
}
