import {
  t,
  translatedError,
  currentLanguage,
} from '../../shared/i18n/index.ts';
import type {
  CommunityFollower,
  CommunityFollowerTab,
  CommunityFollowers,
} from '../../shared/community-followers/index.ts';
import {
  clearLoading,
  loadingPlaceholder,
} from '../loading-placeholder/index.ts';
import { menuIcon } from '../menu-icons/index.ts';
import type { MenuIconName } from '../menu-icons/index.ts';
import { communityElement as el } from './elements.ts';
import { readFollowers } from './followers.ts';
import type { FollowersAccess } from './followers.ts';
import { communityRoleMark } from './presentation.ts';
import { manageButton, personAvatar } from './manage-section.ts';

interface PeopleTab {
  kind: CommunityFollowerTab;
  label: string;
  icon: MenuIconName;
  empty: string;
}
interface FollowerPage extends FollowersAccess {
  /** The way back to the community, drawn like the one above a post. */
  back: HTMLElement;
  /** Followers the community already reported, shown before the list loads. */
  total: number;
  tab: CommunityFollowerTab;
}

/** The list an address asks for; “followed by people you follow” has its own. */
export function addressedPeopleTab(
  params: URLSearchParams,
): CommunityFollowerTab {
  return params.get('tab') === 'known' ? 'known' : 'all';
}
function peopleTabs(signedIn: boolean): PeopleTab[] {
  return [
    {
      kind: 'all',
      label: t('Followers'),
      icon: 'group',
      empty: t('No followers yet.'),
    },
    ...(signedIn
      ? [
          {
            kind: 'known',
            label: t('You follow'),
            icon: 'profile',
            empty: t('No one you follow is here yet.'),
          } as const,
        ]
      : []),
    {
      kind: 'staff',
      label: t('Team'),
      icon: 'shield',
      empty: t('No profiles in this list.'),
    },
  ];
}
function roleChip(role: 'owner' | 'moderator'): HTMLElement {
  const chip = el('span', '', 'community-person-role');
  chip.append(
    communityRoleMark(role),
    el('span', role === 'owner' ? t('Owner') : t('Moderator')),
  );
  return chip;
}
/** The team arrives by name; its owner leads. */
function ownerFirst(people: CommunityFollower[]): CommunityFollower[] {
  return [...people].sort(
    (a, b) => Number(b.role === 'owner') - Number(a.role === 'owner'),
  );
}
function person(profile: CommunityFollower, signal: AbortSignal): HTMLElement {
  const link = el('a', '', 'community-person');
  link.href = `#users?id=${profile.id}`;
  link.append(
    personAvatar(profile, signal),
    el('strong', `@${profile.handle}`),
  );
  if (profile.role) link.append(roleChip(profile.role));
  return link;
}

/** The people of a community (26/12/2026): one list at a time, under tabs. */
export function mountCommunityFollowerPage(
  host: HTMLElement,
  input: FollowerPage,
): void {
  const tabs = peopleTabs(input.signedIn),
    panel = el('section', '', 'community-people'),
    bar = el('nav', '', 'community-page-tabs community-people-tabs'),
    list = el('div', '', 'community-people-list'),
    status = el('p', '', 'community-people-status'),
    more = manageButton(t('View more'), () => void load(true));
  let current = tabs.find((tab) => tab.kind === input.tab) ?? tabs[0]!,
    next: string | null = null,
    generation = 0;
  bar.setAttribute('aria-label', t('Follower lists'));
  status.setAttribute('role', 'status');

  const buttons = tabs.map((tab) => {
    const node = el('button'),
      count = el('span', '', 'community-people-count');
    node.type = 'button';
    node.append(menuIcon(tab.icon), el('span', tab.label), count);
    node.addEventListener('click', () => {
      current = tab;
      mark();
      void load(false);
    });
    return { kind: tab.kind, node, count };
  });
  function mark(): void {
    for (const { kind, node } of buttons)
      node.setAttribute('aria-current', String(kind === current.kind));
  }
  function showCount(kind: CommunityFollowerTab, total: number): void {
    const button = buttons.find((entry) => entry.kind === kind);
    if (button)
      button.count.textContent = total.toLocaleString(currentLanguage());
  }
  function paint(page: CommunityFollowers): void {
    const people =
      current.kind === 'staff' ? ownerFirst(page.items) : page.items;
    list.append(...people.map((profile) => person(profile, input.signal)));
    next = page.next;
    more.hidden = !next;
    showCount(current.kind, page.total);
    if (!page.total) status.textContent = current.empty;
  }
  async function load(append: boolean): Promise<void> {
    const turn = ++generation,
      stale = () =>
        turn !== generation || input.signal.aborted || !panel.isConnected;
    more.hidden = true;
    status.textContent = '';
    if (!append) list.replaceChildren();
    list.append(loadingPlaceholder('rows', t('Loading followers…')));
    try {
      const page = await readFollowers(
        input,
        current.kind,
        append ? next : null,
      );
      if (stale()) return;
      clearLoading(list);
      paint(page);
    } catch (error: unknown) {
      if (stale()) return;
      clearLoading(list);
      // The rows already shown stay, and the next page can be asked again.
      more.hidden = !append;
      status.textContent =
        error instanceof Error
          ? translatedError(error.message)
          : t('Followers unavailable.');
    }
  }
  mark();
  showCount('all', input.total);
  bar.append(...buttons.map(({ node }) => node));
  panel.append(input.back, bar, list, status, more);
  host.append(panel);
  void load(false);
}
