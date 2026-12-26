import { t, translatedError } from '../../shared/i18n/index.ts';
import { communityStickerPack } from '../../shared/community-stickers/index.ts';
import type { CommunityStickerPack } from '../../shared/community-stickers/index.ts';
import { publicStickerLimits } from '../../shared/public-stickers/index.ts';
import { stickerLink, stickerReference } from '../../shared/stickers/index.ts';
import {
  chooseSticker,
  refreshStickerPacks,
  stickerDisplay,
  stickerFigure,
} from '../stickers/index.ts';
import { settingsGlyphElement } from '../settings-ui/index.ts';
import { communityElement as el } from './elements.ts';
import { manageButton, manageSection } from './manage-section.ts';

type Request = (
  operation: string,
  data: Record<string, unknown>,
) => Promise<unknown>;
interface PackAccess {
  community: string;
  request: Request;
  signal: AbortSignal;
}

/** Reads and changes one pack; every answer is the pack as it is now. */
class PackView {
  readonly status = el('p', '', 'community-sticker-status');
  private readonly access: PackAccess;
  private readonly draw: (pack: CommunityStickerPack) => void;
  private busy = false;
  constructor(access: PackAccess, draw: (pack: CommunityStickerPack) => void) {
    this.access = access;
    this.draw = draw;
    this.status.setAttribute('role', 'status');
  }
  load(): Promise<void> {
    this.status.textContent = t('Loading stickers…');
    return this.run('sticker-pack', () => Promise.resolve({}));
  }
  /** `data` may stop the change by resolving to null (cancelled choice). */
  async run(
    operation: string,
    data: () => Promise<Record<string, unknown> | null>,
  ): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const extra = await data();
      if (!extra || this.access.signal.aborted) return;
      const pack = communityStickerPack(
        await this.access.request(operation, {
          id: this.access.community,
          ...extra,
        }),
      );
      if (operation !== 'sticker-pack') refreshStickerPacks();
      if (this.access.signal.aborted) return;
      this.status.textContent = '';
      this.draw(pack);
    } catch (error: unknown) {
      if (this.access.signal.aborted) return;
      this.status.textContent =
        error instanceof Error
          ? translatedError(error.message)
          : t('Could not complete the operation.');
    } finally {
      this.busy = false;
    }
  }
}
function action(label: string, work: () => void): HTMLButtonElement {
  const button = el('button', label);
  button.type = 'button';
  button.addEventListener('click', work);
  return button;
}
function figure(id: string, signal: AbortSignal): HTMLElement | null {
  const reference = stickerReference(stickerLink('public', id));
  return (
    reference && stickerFigure(reference, stickerDisplay(undefined, signal))
  );
}

/** The Stickers tab of a community page, read when it is first opened. */
export function communityStickerPanel(access: PackAccess): {
  node: HTMLElement;
  open: () => void;
} {
  const node = el('section', '', 'community-stickers'),
    head = el('div', '', 'community-stickers-head'),
    wall = el('div', '', 'community-sticker-wall');
  let opened = false;
  const view: PackView = new PackView(access, (pack) => {
    head.replaceChildren(...packHead(pack, access.community, view));
    wall.hidden = !pack.stickers.length;
    wall.replaceChildren(
      ...pack.stickers.flatMap((id) => figure(id, access.signal) ?? []),
    );
    if (!pack.stickers.length)
      view.status.textContent = t('This community has no stickers yet.');
  });
  wall.hidden = true;
  node.append(head, view.status, wall);
  return {
    node,
    open: () => {
      if (opened) return;
      opened = true;
      void view.load();
    },
  };
}
/** What the pack is on the left, the one thing this reader can do on the right. */
function packHead(
  pack: CommunityStickerPack,
  community: string,
  view: PackView,
): HTMLElement[] {
  const title = el('div', '', 'community-stickers-title'),
    total = pack.stickers.length;
  title.append(el('strong', t('Sticker pack')));
  if (total)
    title.append(
      el('span', total === 1 ? t('1 sticker') : t('{0} stickers', [total])),
    );
  if (pack.manages) {
    const manage = el('a', '', 'set-btn');
    manage.href = `#communities?id=${community}&view=manage`;
    manage.append(
      settingsGlyphElement('pencil'),
      el('span', t('Manage stickers')),
    );
    return [title, manage];
  }
  if (!total && !pack.added) return [];
  if (!pack.following) {
    title.append(el('span', t('Follow the community to add its stickers.')));
    return [title];
  }
  return [
    title,
    manageButton(
      pack.added ? t('Remove pack') : t('Add pack'),
      () => {
        void view.run('sticker-add', () =>
          Promise.resolve({ added: !pack.added }),
        );
      },
      pack.added ? { icon: 'trash' } : { icon: 'plus', tone: 'primary' },
    ),
  ];
}

/** Owners and moderators add and remove the community's stickers. */
export function mountCommunityStickerEditor(
  host: HTMLElement,
  access: PackAccess,
): void {
  const grid = el('div', '', 'community-sticker-grid'),
    count = el('span', '', 'manage-count'),
    add = manageButton(
      t('Add sticker'),
      () => {
        void view.run('sticker-include', async () => {
          const sticker = await chooseSticker();
          return sticker ? { sticker } : null;
        });
      },
      { icon: 'plus' },
    );
  const view: PackView = new PackView(access, (pack) => {
    const total = pack.stickers.length + pack.waiting.length;
    count.textContent = `${String(total)}/${String(publicStickerLimits.perPack)}`;
    add.disabled = total >= publicStickerLimits.perPack;
    grid.replaceChildren(
      ...pack.stickers.map((id) =>
        editorTile(id, figure(id, access.signal), view),
      ),
      ...pack.waiting.map((id) =>
        editorTile(id, el('small', t('Under review')), view),
      ),
    );
    if (!total) view.status.textContent = t('No stickers yet.');
  });
  const card = manageSection(host, {
    title: t('Sticker pack'),
    tip: t(
      'Followers can add this pack to their stickers. Owners and moderators choose up to 30 pictures, GIFs or short videos.',
    ),
    actions: [count, add],
  });
  card.classList.add('community-sticker-card');
  card.append(grid, view.status);
  void view.load();
}
function editorTile(
  id: string,
  content: HTMLElement | null,
  view: PackView,
): HTMLElement {
  const tile = el('div', '', 'community-sticker-tile'),
    remove = action('×', () => {
      if (!window.confirm(t('Remove this sticker from the pack?'))) return;
      void view.run('sticker-exclude', () => Promise.resolve({ sticker: id }));
    });
  remove.className = 'community-sticker-remove';
  remove.setAttribute('aria-label', t('Remove sticker'));
  if (content) tile.append(content);
  tile.append(remove);
  return tile;
}
