import { t } from '../../shared/i18n/index.ts';
import { keys, object } from '../../shared/account/index.ts';
import {
  communityArray,
  communityCursor,
} from '../../shared/communities/index.ts';
import { customBadge } from '../../shared/community-badges/index.ts';
import type { CustomBadge } from '../../shared/community-badges/index.ts';
import { publicProfile } from '../../shared/public-profile/index.ts';
import type { PublicProfile } from '../../shared/public-profile/index.ts';
import type { CommunityActions } from './actions.ts';
import { communityElement as el, communityField } from './elements.ts';
import { openManageDialog } from './manage-dialog.ts';
import { manageList } from './manage-list.ts';
import type { ManagePage } from './manage-list.ts';
import {
  manageButton,
  manageIconButton,
  manageRow,
  manageSection,
  manageTile,
  personAvatar,
  personLink,
} from './manage-section.ts';
import { personPicker } from './person-picker.ts';

/** Badges are recognition; giving one never calls the role operation. */
export function mountCommunityBadges(
  host: HTMLElement,
  id: string,
  actions: CommunityActions,
): void {
  const card = manageSection(host, {
    title: t('Badges'),
    tip: t(
      'A label next to a person’s name in this community. It gives no powers. Up to 20 badges, three per person.',
    ),
    actions: [
      manageButton(t('New badge'), () => nameDialog(null), { icon: 'plus' }),
    ],
  });
  const list = manageList<CustomBadge>(card, {
    signal: actions.signal,
    empty: t('No badges yet. Create one to highlight people.'),
    read: async () => {
      const data = object(await actions.request('badge-list', { id }));
      keys(data, ['items']);
      return {
        items: communityArray(data['items']).map(customBadge),
        next: null,
      };
    },
    row: (badge) =>
      manageRow({
        lead: manageTile('badge'),
        label: badge.label,
        controls: [
          manageButton(t('People'), () =>
            peopleDialog({ community: id, badge, actions }),
          ),
          manageIconButton('pencil', t('Rename {0}', [badge.label]), () =>
            nameDialog(badge),
          ),
          manageIconButton('trash', t('Delete {0}', [badge.label]), () =>
            deleteDialog(badge),
          ),
        ],
      }),
  });
  function nameDialog(badge: CustomBadge | null): void {
    // The identifier survives a failed answer, so a retry cannot create twins.
    const created = crypto.randomUUID();
    let label: { value: string } = { value: '' };
    openManageDialog({
      title: badge ? t('Rename badge') : t('New badge'),
      signal: actions.signal,
      run: actions.query,
      build: (body) => {
        label = communityField(body, t('Badge name (text or emoji)'), {
          maximum: 32,
          value: badge?.label ?? '',
        });
      },
      actions: [
        {
          label: badge ? t('Save') : t('Create badge'),
          ready: () =>
            label.value.trim() !== '' && label.value.trim() !== badge?.label,
          work: async () => {
            await actions.request(badge ? 'badge-edit' : 'badge-create', {
              id,
              badge: badge?.id ?? created,
              ...(badge ? { revision: badge.revision } : {}),
              label: label.value,
            });
            await list.reload();
          },
        },
      ],
    });
  }
  function deleteDialog(badge: CustomBadge): void {
    openManageDialog({
      title: t('Delete the badge {0}?', [badge.label]),
      text: t('If someone has this badge, take it back under People first.'),
      signal: actions.signal,
      run: actions.query,
      actions: [
        {
          label: t('Delete badge'),
          tone: 'danger',
          work: async () => {
            await actions.request('badge-delete', {
              id,
              badge: badge.id,
              revision: badge.revision,
            });
            await list.reload();
          },
        },
      ],
    });
  }
}
interface BadgePeople {
  community: string;
  badge: CustomBadge;
  actions: CommunityActions;
}
/** Who has the badge: give it to someone, or take it back from the list. */
function peopleDialog(input: BadgePeople): void {
  const { community, badge, actions } = input;
  let person: () => PublicProfile | null = () => null;
  const assign = (target: string, enabled: boolean) =>
    actions.request('badge-assign', {
      id: community,
      badge: badge.id,
      target,
      enabled,
    });
  openManageDialog({
    title: t('People with {0}', [badge.label]),
    dismiss: t('Close'),
    signal: actions.signal,
    run: actions.query,
    build: (body, form) => {
      const people = el('div', '', 'set-card manage-dialog-list');
      const members = manageList<PublicProfile>(people, {
        signal: form.signal,
        empty: t('No one has this badge yet.'),
        read: (after) => badgeMembers(input, after),
        row: (profile) => {
          const remove = manageButton(
            t('Remove'),
            () => {
              remove.disabled = true;
              form.failed(null);
              void assign(profile.id, false).then(
                () => members.reload(),
                (error: unknown) => {
                  remove.disabled = false;
                  form.failed(error);
                },
              );
            },
            { tone: 'danger' },
          );
          return manageRow({
            lead: personAvatar(profile, form.signal),
            label: personLink(profile),
            controls: [remove],
          });
        },
      });
      person = personPicker(body, form);
      body.append(people);
    },
    actions: [
      {
        label: t('Give badge'),
        ready: () => person() !== null,
        work: async () => {
          await assign(person()!.id, true);
        },
      },
    ],
  });
}
async function badgeMembers(
  input: BadgePeople,
  after: string | null,
): Promise<ManagePage<PublicProfile>> {
  const data = object(
    await input.actions.request('badge-members', {
      id: input.community,
      badge: input.badge.id,
      after,
    }),
  );
  keys(data, ['items', 'next']);
  return {
    items: communityArray(data['items']).map(publicProfile),
    next: communityCursor(data['next']),
  };
}
