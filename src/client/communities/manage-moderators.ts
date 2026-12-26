import { t } from '../../shared/i18n/index.ts';
import { keys, object } from '../../shared/account/index.ts';
import {
  communityArray,
  communityCursor,
} from '../../shared/communities/index.ts';
import type { CommunityState } from '../../shared/communities/index.ts';
import { publicProfile } from '../../shared/public-profile/index.ts';
import type { PublicProfile } from '../../shared/public-profile/index.ts';
import type { CommunityActions } from './actions.ts';
import { openManageDialog } from './manage-dialog.ts';
import { manageList } from './manage-list.ts';
import {
  manageButton,
  manageRow,
  manageSection,
  personAvatar,
  personLink,
} from './manage-section.ts';
import { personPicker } from './person-picker.ts';

/** Everyone who helps manage; only the owner adds or removes them. */
export function mountCommunityModerators(
  host: HTMLElement,
  state: CommunityState,
  actions: CommunityActions,
): void {
  const owner = state.role === 'owner';
  const setRole = (target: string, moderator: boolean) =>
    actions.save('role', {
      id: state.community.id,
      revision: state.community.revision,
      target,
      moderator,
    });
  function add(): void {
    let person: () => PublicProfile | null = () => null;
    openManageDialog({
      title: t('Add moderator'),
      text: t(
        'Moderators edit the community page, tags and stickers, remove posts, suspend people and answer reports.',
      ),
      signal: actions.signal,
      run: actions.query,
      build: (body, form) => {
        person = personPicker(body, form);
      },
      actions: [
        {
          label: t('Add moderator'),
          ready: () => person() !== null,
          work: () => setRole(person()!.id, true),
        },
      ],
    });
  }
  function remove(profile: PublicProfile): void {
    openManageDialog({
      title: t('Remove @{0} as moderator?', [profile.handle]),
      text: t('They stay in the community as a regular member.'),
      signal: actions.signal,
      run: actions.query,
      actions: [
        {
          label: t('Remove'),
          tone: 'danger',
          work: () => setRole(profile.id, false),
        },
      ],
    });
  }
  const card = manageSection(host, {
    title: t('Moderators'),
    tip: t('People who help you run this community. Only the owner adds them.'),
    actions: owner
      ? [manageButton(t('Add moderator'), add, { icon: 'plus' })]
      : [],
  });
  manageList(card, {
    signal: actions.signal,
    empty: t('No moderators yet.'),
    read: async (after) => {
      const data = object(
        await actions.request('staff', { id: state.community.id, after }),
      );
      keys(data, ['items', 'next']);
      return {
        items: communityArray(data['items']).map(publicProfile),
        next: communityCursor(data['next']),
      };
    },
    row: (profile) =>
      manageRow({
        lead: personAvatar(profile, actions.signal),
        label: personLink(profile),
        controls: owner
          ? [
              manageButton(t('Remove'), () => remove(profile), {
                tone: 'danger',
              }),
            ]
          : [],
      }),
  });
}
