import { communityHref } from '../../shared/app-routes/index.ts';
import type { ExplorePage } from '../../shared/community-discovery/index.ts';
import { showPublicAvatar } from '../public-media/index.ts';
import { communityElement as el } from './elements.ts';
import { communityAvatar } from './presentation.ts';
import { communityActivity, communityDetail } from './ranking-row.ts';

interface RankingViewOptions {
  offset: number;
  signal: AbortSignal;
  addCleanup: (cleanup: () => void) => void;
}

/** Presentation only: pagination and resource ownership stay with discovery. */
export function renderCommunityRanking(
  container: HTMLElement,
  page: ExplorePage,
  options: RankingViewOptions,
): number {
  let offset = options.offset;
  for (const item of page.items) {
    const row = el('li', '', 'ranking-row'),
      open = el('a', '', 'ranking-link'),
      avatar = communityAvatar(item.community.name),
      copy = el('span', '', 'ranking-side-copy'),
      numbers = el('span', '', 'ranking-side-numbers');
    open.href = communityHref(item.community);
    copy.append(
      el('strong', item.community.name),
      communityDetail(item.community),
    );
    numbers.append(
      ...communityActivity({
        interactions: item.interactions ?? 0,
        previous: item.previousInteractions ?? 0,
      }),
    );
    open.append(
      el('span', String(++offset), 'ranking-position'),
      avatar,
      copy,
      numbers,
    );
    row.append(open);
    container.append(row);
    if (item.community.avatar)
      options.addCleanup(
        showPublicAvatar(avatar, {
          kind: 'community-photo',
          target: item.community.id,
          reference: item.community.avatar,
          signal: options.signal,
        }),
      );
  }
  return offset;
}
