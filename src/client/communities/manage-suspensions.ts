import { currentLanguage, t } from '../../shared/i18n/index.ts';
import { keys, object } from '../../shared/account/index.ts';
import {
  communityArray,
  communityCursor,
  sanction,
} from '../../shared/communities/index.ts';
import type {
  CommunityState,
  Sanction,
} from '../../shared/communities/index.ts';
import type { PublicProfile } from '../../shared/public-profile/index.ts';
import type { CommunityActions } from './actions.ts';
import { communityElement as el, communityField } from './elements.ts';
import { openManageDialog } from './manage-dialog.ts';
import type { ManageDialogAction } from './manage-dialog.ts';
import { manageList } from './manage-list.ts';
import {
  manageButton,
  manageChip,
  manageRow,
  manageSection,
  manageTile,
  personAvatar,
  personLink,
} from './manage-section.ts';
import { personPicker } from './person-picker.ts';

/** Lifted by a moderator, or its time ran out. */
export function suspensionEnded(record: Sanction): boolean {
  return (
    record.lifted ||
    (record.until !== null && Date.parse(record.until) <= Date.now())
  );
}
function appealOpen(record: Sanction): boolean {
  return (
    record.appeal !== null &&
    record.decision === null &&
    !suspensionEnded(record)
  );
}
function period(record: Sanction): string {
  if (suspensionEnded(record)) return t('Ended');
  if (!record.until) return t('Until someone ends it');
  return t('Until {0}', [
    new Date(record.until).toLocaleString(currentLanguage(), {
      dateStyle: 'medium',
      timeStyle: 'short',
    }),
  ]);
}
/** Suspended people, their appeals and past suspensions. */
export function suspensionList(
  card: HTMLElement,
  input: {
    state: CommunityState;
    actions: CommunityActions;
    empty: string;
    controls: (record: Sanction) => HTMLElement[];
  },
): void {
  const { state, actions } = input;
  manageList(card, {
    signal: actions.signal,
    empty: input.empty,
    past: { title: t('Past suspensions'), is: suspensionEnded },
    read: async (after) => {
      const data = object(
        await actions.request('sanctions', { id: state.community.id, after }),
      );
      keys(data, ['items', 'next']);
      return {
        items: communityArray(data['items']).map(sanction),
        next: communityCursor(data['next']),
      };
    },
    row: (record) =>
      manageRow({
        lead: record.target
          ? personAvatar(record.target, actions.signal)
          : manageTile('revoke'),
        label: record.target ? personLink(record.target) : t('Removed profile'),
        meta: [
          period(record),
          t('Reason: {0}', [record.reason]),
          record.appeal && t('Appeal: {0}', [record.appeal]),
          record.decision && t('Reply: {0}', [record.decision]),
        ],
        controls: input.controls(record),
      }),
  });
}

export function mountCommunitySuspensions(
  host: HTMLElement,
  state: CommunityState,
  actions: CommunityActions,
): void {
  const card = manageSection(host, {
    title: t('Suspended people'),
    tip: t(
      'Suspended people can read the community but cannot post, reply or vote. They see the reason and can appeal once.',
    ),
    actions: [
      manageButton(t('Suspend'), () => suspendDialog(state, actions), {
        icon: 'plus',
      }),
    ],
  });
  suspensionList(card, {
    state,
    actions,
    empty: t('No one is suspended.'),
    controls: (record) => {
      if (suspensionEnded(record)) return [];
      const waiting = appealOpen(record);
      return [
        ...(waiting ? [manageChip(t('Appeal waiting'), 'warn')] : []),
        manageButton(waiting ? t('Answer appeal') : t('End suspension'), () =>
          reviewDialog(state, actions, record),
        ),
      ];
    },
  });
}
function suspendDialog(state: CommunityState, actions: CommunityActions): void {
  const record = crypto.randomUUID(),
    days = durationSelect();
  let person: () => PublicProfile | null = () => null,
    reason: { value: string } = { value: '' };
  openManageDialog({
    title: t('Suspend someone'),
    signal: actions.signal,
    run: actions.query,
    build: (body, form) => {
      person = personPicker(body, form);
      const label = el('label', t('For how long'));
      label.append(days);
      body.append(label);
      reason = communityField(
        body,
        t('Reason (the person and the moderators see it)'),
        { maximum: 1000, multiline: true },
      );
    },
    actions: [
      {
        label: t('Suspend'),
        tone: 'danger',
        ready: () => person() !== null && reason.value.trim() !== '',
        work: () =>
          actions.save('sanction', {
            id: state.community.id,
            revision: state.community.revision,
            target: person()!.id,
            record,
            reason: reason.value,
            days: days.value === 'permanent' ? null : Number(days.value),
          }),
      },
    ],
  });
}
function durationSelect(): HTMLSelectElement {
  const days = el('select');
  for (const [value, title] of [
    ['1', t('1 day')],
    ['7', t('7 days')],
    ['30', t('30 days')],
    ['permanent', t('Until someone ends it')],
  ] as const) {
    const option = el('option', title);
    option.value = value;
    days.append(option);
  }
  days.value = '1';
  return days;
}
function reviewDialog(
  state: CommunityState,
  actions: CommunityActions,
  record: Sanction,
): void {
  const waiting = appealOpen(record);
  let reply: { value: string } = { value: '' };
  const decide = (lift: boolean): ManageDialogAction => ({
    label: lift ? t('End suspension') : t('Keep suspension'),
    tone: lift ? 'primary' : 'danger',
    ready: () => reply.value.trim() !== '',
    work: () =>
      actions.save('decide-sanction', {
        id: state.community.id,
        revision: state.community.revision,
        record: record.id,
        decision: reply.value,
        lift,
      }),
  });
  openManageDialog({
    title: waiting ? t('Answer appeal') : t('End suspension'),
    signal: actions.signal,
    run: actions.query,
    build: (body) => {
      const quote = el('div', '', 'manage-quote');
      if (record.target) quote.append(el('strong', `@${record.target.handle}`));
      quote.append(el('p', t('Reason: {0}', [record.reason])));
      if (record.appeal)
        quote.append(el('p', t('Appeal: {0}', [record.appeal])));
      body.append(quote);
      reply = communityField(body, t('Reply (the person sees it)'), {
        maximum: 1000,
        multiline: true,
      });
    },
    actions: waiting ? [decide(false), decide(true)] : [decide(true)],
  });
}
/** The affected person's one answer to a suspension. */
export function appealDialog(
  state: CommunityState,
  actions: CommunityActions,
  record: Sanction,
): void {
  let text: { value: string } = { value: '' };
  openManageDialog({
    title: t('Appeal suspension'),
    text: t('You can appeal each suspension once. The moderators read it.'),
    signal: actions.signal,
    run: actions.query,
    build: (body) => {
      text = communityField(body, t('Your appeal'), {
        maximum: 2000,
        multiline: true,
      });
    },
    actions: [
      {
        label: t('Submit appeal'),
        ready: () => text.value.trim() !== '',
        work: () =>
          actions.save('appeal', {
            id: state.community.id,
            record: record.id,
            text: text.value,
          }),
      },
    ],
  });
}
