import { communityHref } from '../../shared/app-routes/index.ts';
import { communityTopics } from '../../shared/community-classification/index.ts';
import { explorePage } from '../../shared/community-discovery/index.ts';
import type { ExplorePage } from '../../shared/community-discovery/index.ts';
import { currentLanguage, t } from '../../shared/i18n/index.ts';
import { showPublicAvatar } from '../public-media/index.ts';
import { topicDot } from './classification.ts';
import { communityRead } from './controller.ts';
import { communityElement as el } from './elements.ts';
import { communityAvatar } from './presentation.ts';
import { growthLabel } from './ranking-side-growth.ts';

type ExploreItem = ExplorePage['items'][number];
const places = 5;

/** The home page shows only communities people used this week, and none marked
 * NSFW: visitors have not chosen to see those. */
export function spotlightCommunities(
  items: readonly ExploreItem[],
): ExploreItem[] {
  return items
    .filter(
      (item) =>
        item.participants > 0 && item.community.classification?.nsfw !== true,
    )
    .slice(0, places);
}

/**
 * This week's Trending for the visitor's home page (25/12/2026): the real
 * ranking, read once without credentials. Places nobody holds are shown as
 * open instead of being filled with invented communities.
 */
export async function mountCommunitySpotlight(
  host: HTMLElement,
  signal: AbortSignal,
): Promise<void> {
  const list = el('ol', '', 'spotlight-list');
  list.setAttribute('aria-busy', 'true');
  list.append(...Array.from({ length: places }, (_, i) => place(i + 1)));
  host.replaceChildren(list);
  try {
    const page = explorePage(
      await communityRead(
        '/api/communities/explore?order=trending&period=week',
        AbortSignal.any([signal, AbortSignal.timeout(8000)]),
      ),
    );
    if (signal.aborted) return;
    const items = spotlightCommunities(page.items);
    list.replaceChildren(
      ...Array.from({ length: places }, (_, index) => {
        const item = items[index];
        return item
          ? ranked(item, index + 1, signal)
          : open(index + 1, index === items.length);
      }),
    );
  } catch {
    // Without an answer nothing is claimed about the places.
    if (signal.aborted) return;
    const failed = el('p', t('Could not load the ranking.'), 'spotlight-note');
    failed.setAttribute('role', 'status');
    host.append(failed);
  } finally {
    list.removeAttribute('aria-busy');
  }
}

function place(rank: number): HTMLElement {
  const row = el('li', '', 'spotlight-row');
  row.append(
    el('span', String(rank), 'spotlight-rank'),
    el('span', '', 'spotlight-seat'),
  );
  return row;
}
/** The best free place invites a new community. */
function open(rank: number, next: boolean): HTMLElement {
  const row = place(rank);
  row.dataset['open'] = 'true';
  row.append(el('span', t('This spot is open'), 'spotlight-name'));
  if (next) {
    const take = el('a', t('Take it'), 'spotlight-take');
    take.href = '#communities?view=create';
    row.append(take);
  }
  return row;
}
function ranked(
  item: ExploreItem,
  rank: number,
  signal: AbortSignal,
): HTMLElement {
  const { community } = item;
  const row = el('li', '', 'spotlight-row');
  const link = el('a', '', 'spotlight-link');
  link.href = communityHref(community);
  const avatar = communityAvatar(community.name);
  if (community.avatar)
    showPublicAvatar(avatar, {
      kind: 'community-photo',
      target: community.id,
      reference: community.avatar,
      signal,
    });
  const name = el('span', '', 'spotlight-name');
  name.append(el('strong', community.name));
  const topic = communityTopics.find(
    (entry) => entry.id === community.classification?.topics[0],
  );
  if (topic) {
    const label = el('small', t(topic.label));
    label.prepend(topicDot(topic.id));
    name.append(label);
  }
  const numbers = el('span', '', 'spotlight-numbers');
  const active = new Intl.NumberFormat(currentLanguage(), {
    notation: 'compact',
  }).format(item.participants);
  numbers.append(
    el('strong', t('{0} active', [active])),
    growthLabel({
      participants: item.participants,
      previous: item.previousParticipants,
      title: 'ranking.growth-title',
    }),
  );
  link.append(
    el('span', String(rank), 'spotlight-rank'),
    avatar,
    name,
    numbers,
  );
  row.append(link);
  return row;
}
