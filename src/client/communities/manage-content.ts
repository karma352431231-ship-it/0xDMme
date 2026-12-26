import { t } from '../../shared/i18n/index.ts';
import type { CommunityState } from '../../shared/communities/index.ts';
import { classificationBadges } from './classification.ts';
import { communityElement as el } from './elements.ts';
import { manageRow, manageSection, manageTile } from './manage-section.ts';

/** The owner's content label, saved by its switch, and the fixed topics. */
export function mountCommunityContent(
  host: HTMLElement,
  state: CommunityState,
  save: (nsfw: boolean) => Promise<void>,
): void {
  const { classification } = state.community;
  if (state.role !== 'owner' || !classification) return;
  const nsfw = el('input', '', 'set-switch');
  nsfw.type = 'checkbox';
  nsfw.checked = classification.nsfw;
  nsfw.setAttribute('role', 'switch');
  nsfw.setAttribute('aria-label', t('community.nsfw.label'));
  nsfw.addEventListener('change', () => {
    void save(nsfw.checked).then(() => {
      // A saved change redraws the screen; still here, it was refused.
      if (nsfw.isConnected) nsfw.checked = classification.nsfw;
    });
  });
  manageSection(host, { title: t('Content') }).append(
    manageRow({
      lead: manageTile('warning'),
      label: t('community.nsfw.label'),
      tip: t('community.nsfw.hint'),
      controls: [nsfw],
    }),
    manageRow({
      lead: manageTile('globe'),
      label: t('Topics'),
      tip: t(
        'Topics are chosen when the community is created and cannot be changed.',
      ),
      controls: [
        classificationBadges({ nsfw: false, topics: classification.topics }),
      ],
    }),
  );
}
