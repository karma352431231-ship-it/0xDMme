import { t } from '../../shared/i18n/index.ts';
import type { CommunityState } from '../../shared/communities/index.ts';
import type { CommunityActions } from './actions.ts';
import { mountCommunityModerators } from './manage-moderators.ts';
import { mountTransferOffer } from './manage-ownership.ts';
import { mountOwnReports, mountReceivedReports } from './manage-reports.ts';
import { manageButton, manageSection } from './manage-section.ts';
import {
  appealDialog,
  mountCommunitySuspensions,
  suspensionEnded,
  suspensionList,
} from './manage-suspensions.ts';
export type { CommunityActions } from './actions.ts';

/** The Moderation tab: what waits for an answer first, then who is who. */
export function mountCommunityModeration(
  host: HTMLElement,
  state: CommunityState,
  actions: CommunityActions,
): void {
  mountTransferOffer(host, state, actions);
  mountReceivedReports(host, state, actions);
  mountCommunitySuspensions(host, state, actions);
  mountCommunityModerators(host, state, actions);
}
/** What a member sees of governance: offers, own suspensions, own reports. */
export function mountCommunityParticipation(
  host: HTMLElement,
  state: CommunityState,
  actions: CommunityActions,
): void {
  mountTransferOffer(host, state, actions);
  const card = manageSection(host, { title: t('Your suspensions') });
  suspensionList(card, {
    state,
    actions,
    empty: t('You were never suspended here.'),
    controls: (record) =>
      record.appeal || suspensionEnded(record)
        ? []
        : [
            manageButton(t('Appeal'), () =>
              appealDialog(state, actions, record),
            ),
          ],
  });
  mountOwnReports(host, state, actions);
}
