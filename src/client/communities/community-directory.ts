import { t } from '../../shared/i18n/index.ts';
import type { Communities } from './controller.ts';
import type { CommunityScreen } from './screen.ts';
import { communityHref } from '../../shared/app-routes/index.ts';
import type {
  Community,
  CommunityPage,
} from '../../shared/communities/index.ts';
import {
  communityButton,
  communityCard,
  communityElement,
  communityLink,
} from './elements.ts';
import { missingPublicProfile } from '../public-action-guidance/index.ts';
import { CommunityDirectory } from './directory-refresh.ts';
import type { DirectoryView } from './directory-refresh.ts';
import { CommunityPhotos } from './community-photos.ts';
import { communityAvatar, iconLabel } from './presentation.ts';
interface DirectoryOptions {
  controller: Pick<Communities, 'list'>;
  signal: () => AbortSignal;
  run: (work: () => Promise<void>) => Promise<void>;
}
/** Owns main-list pagination and followed-sidebar rendering, including avatars.
 * The existing sidebar snapshot owner continues to retain unchanged pages. */
export class CommunityDirectoryView {
  private readonly options: DirectoryOptions;
  private cursor: string | null = null;
  private readonly photos = new CommunityPhotos();
  private readonly followed: CommunityDirectory;
  constructor(options: DirectoryOptions) {
    this.options = options;
    this.followed = new CommunityDirectory({
      load: (after) => options.controller.list('following', after),
      created: () => options.controller.list('owned', null),
      rows: (host, page, view) => this.rows(host, page, view.selected),
      release: (host) => this.photos.clear(host),
      run: options.run,
    });
  }
  resetPage(): void {
    this.cursor = null;
  }
  resetSidebar(): void {
    this.followed.reset();
  }
  release(container?: HTMLElement | null): void {
    this.photos.clear(container);
  }
  sidebar(view: DirectoryView): Promise<void> {
    return this.followed.refresh(view);
  }
  private rows(
    container: HTMLElement,
    page: CommunityPage,
    selected: string | null,
  ): void {
    for (const item of page.items) {
      const row = communityElement('div', '', 'community-row');
      const a = communityElement('a', '', 'community-row-link'),
        avatar = communityAvatar(item.name),
        copy = communityElement('span', '', 'community-row-copy');
      a.href = communityHref(item);
      if (item.id === selected) a.setAttribute('aria-current', 'page');
      copy.append(
        communityElement('strong', item.name),
        communityElement('small', this.followerLabel(item)),
      );
      a.append(avatar, copy);
      row.append(a);
      container.append(row);
      this.photos.avatar(avatar, item, this.options.signal());
    }
    if (!page.items.length)
      container.append(
        communityElement('p', t('No communities in this list.')),
      );
  }
  private followerLabel(value: Community): string {
    return t('{0} {1}{2}', [
      value.followers,
      value.followers === 1 ? t('follower') : t('followers'),
      value.archived ? t(' · Archived') : '',
    ]);
  }
  async listing(screen: CommunityScreen, view: string): Promise<void> {
    await (view === 'invitations'
      ? this.invitations(screen)
      : this.mine(screen));
  }
  private async invitations(screen: CommunityScreen): Promise<void> {
    const reload = () => this.options.run(() => this.invitations(screen));
    const page = await this.options.controller.list('invitations', this.cursor);
    if (!screen.current()) return;
    screen.present();
    const card = communityCard(t('Community ownership requests'));
    screen.host.append(card);
    card.append(
      communityElement(
        'p',
        t(
          'Requests from owners who want you to take over their community. Open a community to review the request.',
        ),
      ),
    );
    if (page.items.length) this.rows(card, page, null);
    else
      card.append(communityElement('p', t('No pending ownership requests.')));
    this.cursor = page.next;
    if (page.next) communityButton(card, t('Next page'), reload);
    communityButton(card, t('Reload list'), () => {
      this.cursor = null;
      return reload();
    });
  }
  /**
   * Mine: the reader's lists, then the communities they follow (owner,
   * 26/12/2026). Its rows hold everything "⋯" and "+" offer elsewhere, so
   * navigation.ts draws neither here. Further pages join the same list.
   */
  private async mine(screen: CommunityScreen): Promise<void> {
    try {
      const page = await this.options.controller.list('following', null);
      if (!screen.current()) return;
      const list = this.minePage(screen);
      this.rows(list, page, null);
      this.offerMore(screen, list, page.next);
    } catch (error: unknown) {
      if (!screen.current()) return;
      // The reader's lists stay within reach when the communities do not load.
      this.minePage(screen);
      // The notice above the page already offers to create the profile.
      if (!missingPublicProfile(error)) throw error;
    }
  }
  private minePage(screen: CommunityScreen): HTMLElement {
    screen.present();
    const section = communityElement('section', '', 'community-mine');
    const list = communityElement('div', '', 'community-mine-list');
    section.append(
      personalLinks(),
      communityElement('h2', t('My communities')),
      list,
      createRow(),
    );
    screen.host.append(section);
    return list;
  }
  private offerMore(
    screen: CommunityScreen,
    list: HTMLElement,
    after: string | null,
  ): void {
    if (!after) return;
    const more = communityButton(list, t('Show more'), () =>
      this.options.run(async () => {
        const page = await this.options.controller.list('following', after);
        if (!screen.current()) return;
        more.remove();
        this.rows(list, page, null);
        this.offerMore(screen, list, page.next);
      }),
    );
  }
}

function personalLinks(): HTMLElement {
  const links = communityElement('nav', '', 'community-mine-links');
  links.setAttribute('aria-label', t('Your lists'));
  for (const [key, label, icon] of [
    ['saved', t('Saved'), 'bookmark'],
    ['replies', t('Replies'), 'comment'],
    ['mute-block', t('Mute and block'), 'mute'],
  ] as const)
    iconLabel(communityLink(links, label, `#communities?view=${key}`), icon);
  return links;
}
function createRow(): HTMLElement {
  const row = communityElement(
    'a',
    '',
    'community-row-link community-mine-new',
  );
  row.href = '#communities?view=create';
  const mark = communityElement('span', '', 'community-avatar');
  iconLabel(mark, 'plus');
  row.append(mark, communityElement('strong', t('Create community')));
  return row;
}
