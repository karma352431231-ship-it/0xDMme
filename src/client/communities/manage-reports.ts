import { t } from '../../shared/i18n/index.ts';
import { keys, object } from '../../shared/account/index.ts';
import {
  communityArray,
  communityCursor,
  communityReport,
} from '../../shared/communities/index.ts';
import type {
  CommunityReport,
  CommunityState,
} from '../../shared/communities/index.ts';
import type { CommunityActions } from './actions.ts';
import { communityElement as el, communityField } from './elements.ts';
import { openManageDialog } from './manage-dialog.ts';
import { manageList } from './manage-list.ts';
import {
  manageButton,
  manageRow,
  manageSection,
  manageTile,
} from './manage-section.ts';

function reportList(
  card: HTMLElement,
  input: {
    state: CommunityState;
    actions: CommunityActions;
    own: boolean;
    empty: string;
    controls: (report: CommunityReport) => HTMLElement[];
  },
): void {
  const { state, actions, own } = input;
  manageList<CommunityReport>(card, {
    signal: actions.signal,
    empty: input.empty,
    past: { title: t('Answered reports'), is: (report) => report.resolved },
    read: async (after) => {
      const data = object(
        await actions.request('reports', {
          id: state.community.id,
          after,
          own,
        }),
      );
      keys(data, ['items', 'next']);
      return {
        items: communityArray(data['items']).map(communityReport),
        next: communityCursor(data['next']),
      };
    },
    row: (report) =>
      manageRow({
        lead: manageTile('warning'),
        label: report.reason,
        meta: [
          report.resolved
            ? report.decision && t('Reply: {0}', [report.decision])
            : t('Waiting for an answer'),
        ],
        controls: report.resolved ? [] : input.controls(report),
      }),
  });
}
/** Reports members sent to the owner and moderators. */
export function mountReceivedReports(
  host: HTMLElement,
  state: CommunityState,
  actions: CommunityActions,
): void {
  const card = manageSection(host, {
    title: t('Reports'),
    tip: t(
      'What members reported about this community. You do not see who sent each report; they read your answer.',
    ),
  });
  reportList(card, {
    state,
    actions,
    own: false,
    empty: t('No reports waiting.'),
    controls: (report) => [
      manageButton(t('Answer'), () => answerDialog(state, actions, report)),
    ],
  });
}
function answerDialog(
  state: CommunityState,
  actions: CommunityActions,
  report: CommunityReport,
): void {
  let decision: { value: string } = { value: '' };
  openManageDialog({
    title: t('Answer report'),
    signal: actions.signal,
    run: actions.query,
    build: (body) => {
      const quote = el('div', '', 'manage-quote');
      quote.append(el('p', report.reason));
      body.append(quote);
      decision = communityField(body, t('Your answer (who reported sees it)'), {
        maximum: 1000,
        multiline: true,
      });
    },
    actions: [
      {
        label: t('Send and close report'),
        ready: () => decision.value.trim() !== '',
        work: () =>
          actions.save('resolve-report', {
            id: state.community.id,
            revision: state.community.revision,
            record: report.id,
            decision: decision.value,
          }),
      },
    ],
  });
}
/** A member's own reports, with the way to send a new one. */
export function mountOwnReports(
  host: HTMLElement,
  state: CommunityState,
  actions: CommunityActions,
): void {
  const card = manageSection(host, {
    title: t('Your reports'),
    tip: t(
      'The owner and moderators read your report without seeing who sent it. Their answer appears here.',
    ),
    actions: [
      manageButton(t('Report a problem'), () => reportDialog(state, actions), {
        icon: 'plus',
      }),
    ],
  });
  reportList(card, {
    state,
    actions,
    own: true,
    empty: t('You have not reported anything.'),
    controls: () => [],
  });
}
function reportDialog(state: CommunityState, actions: CommunityActions): void {
  const record = crypto.randomUUID();
  let reason: { value: string } = { value: '' };
  openManageDialog({
    title: t('Report a problem'),
    text: t('The owner and moderators read it without seeing who sent it.'),
    signal: actions.signal,
    run: actions.query,
    build: (body) => {
      reason = communityField(body, t('What happened?'), {
        maximum: 1000,
        multiline: true,
      });
    },
    actions: [
      {
        label: t('Submit report'),
        ready: () => reason.value.trim() !== '',
        work: () =>
          actions.save('report', {
            id: state.community.id,
            record,
            reason: reason.value,
          }),
      },
    ],
  });
}
