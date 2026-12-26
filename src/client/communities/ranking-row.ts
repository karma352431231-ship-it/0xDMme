import type { Community } from '../../shared/communities/index.ts';
import { communityTopics } from '../../shared/community-classification/index.ts';
import { currentLanguage, t } from '../../shared/i18n/index.ts';
import { topicDot } from './classification.ts';
import { communityElement as el } from './elements.ts';
import { growthLabel } from './ranking-side-growth.ts';

/**
 * What a ranked community shows, the same in the column beside the feed and
 * on the Ranking page (owner, 26/12/2026): its topic and followers under the
 * name, and what happened in the period at the end of the row.
 */
export function communityDetail(community: Community): HTMLElement {
  const topic = communityTopics.find(
    (entry) => entry.id === community.classification?.topics[0],
  );
  const detail = el(
    'small',
    [
      topic && t(topic.label),
      followerCount(community.followers),
      community.archived && t('Archived'),
      !topic && community.description,
    ]
      .filter(Boolean)
      .join(' · '),
  );
  if (topic) detail.prepend(topicDot(topic.id));
  return detail;
}

/** Interactions of the period and their growth over the one before it. */
export function communityActivity(input: {
  interactions: number;
  previous: number;
}): HTMLElement[] {
  const total = el(
    'strong',
    t(
      input.interactions === 1
        ? 'ranking.interaction {0}'
        : 'ranking.interactions {0}',
      [compact(input.interactions)],
    ),
  );
  total.title = t('ranking.interactions-title');
  return [
    total,
    growthLabel({
      current: input.interactions,
      previous: input.previous,
      title: 'ranking.growth-title',
    }),
  ];
}

function followerCount(followers: number): string {
  return t(followers === 1 ? 'ranking.follower {0}' : 'ranking.followers {0}', [
    compact(followers),
  ]);
}
function compact(value: number): string {
  return new Intl.NumberFormat(currentLanguage(), {
    notation: 'compact',
  }).format(value);
}
