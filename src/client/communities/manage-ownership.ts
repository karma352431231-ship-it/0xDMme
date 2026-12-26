import { t } from '../../shared/i18n/index.ts';
import type { CommunityState } from '../../shared/communities/index.ts';
import type { PublicProfile } from '../../shared/public-profile/index.ts';
import type { CommunityActions } from './actions.ts';
import { openManageDialog } from './manage-dialog.ts';
import {
  manageButton,
  manageRow,
  manageSection,
  manageTile,
  personAvatar,
} from './manage-section.ts';
import { personPicker } from './person-picker.ts';

function command(state: CommunityState): Record<string, unknown> {
  return { id: state.community.id, revision: state.community.revision };
}
/** Handing the community over. Communities are never archived or deleted here. */
export function mountCommunityOwnership(
  host: HTMLElement,
  state: CommunityState,
  actions: CommunityActions,
): void {
  const card = manageSection(host, { title: t('Transfer ownership') });
  const { transfer } = state;
  card.append(
    transfer
      ? manageRow({
          lead: personAvatar(transfer.target, actions.signal),
          label: t('Waiting for @{0} to accept', [transfer.target.handle]),
          meta: [t('You stay the owner until they accept.')],
          controls: [
            manageButton(t('Cancel transfer'), () => {
              void actions.mutate('transfer-offer', {
                ...command(state),
                target: null,
              });
            }),
          ],
        })
      : manageRow({
          lead: manageTile('transfer'),
          label: t('Give this community to someone else'),
          meta: [t('They become the owner after accepting.')],
          controls: [
            manageButton(t('Choose person'), () =>
              transferDialog(state, actions),
            ),
          ],
        }),
  );
  // Only communities archived before 26/12/2026 can be in this state.
  if (state.community.archived)
    card.append(
      manageRow({
        lead: manageTile('refresh'),
        label: t('This community is archived'),
        meta: [t('Reopen it so people can post again.')],
        controls: [
          manageButton(t('Reopen community'), () => {
            void actions.mutate('archive', {
              ...command(state),
              archived: false,
            });
          }),
        ],
      }),
    );
}
function transferDialog(
  state: CommunityState,
  actions: CommunityActions,
): void {
  let person: () => PublicProfile | null = () => null;
  openManageDialog({
    title: t('Transfer ownership'),
    text: t(
      'When this person accepts, they become the owner and you become a regular member, without access to these settings.',
    ),
    signal: actions.signal,
    run: actions.query,
    build: (body, form) => {
      person = personPicker(body, form);
    },
    actions: [
      {
        label: t('Offer transfer'),
        tone: 'danger',
        ready: () => person() !== null,
        work: () =>
          actions.save('transfer-offer', {
            ...command(state),
            target: person()!.id,
          }),
      },
    ],
  });
}
/** The person a community was offered to accepts it here. */
export function mountTransferOffer(
  host: HTMLElement,
  state: CommunityState,
  actions: CommunityActions,
): void {
  const { transfer } = state;
  if (!transfer || state.role === 'owner') return;
  const card = manageSection(host, { title: t('Transfer to you') });
  card.append(
    manageRow({
      lead: manageTile('transfer'),
      label: t('You were offered this community'),
      meta: [t('By accepting, you become its owner and manage it.')],
      controls: [
        manageButton(
          t('Accept ownership'),
          () => {
            void actions.mutate('transfer-accept', {
              ...command(state),
              offer: transfer.id,
            });
          },
          { tone: 'primary' },
        ),
      ],
    }),
  );
}
