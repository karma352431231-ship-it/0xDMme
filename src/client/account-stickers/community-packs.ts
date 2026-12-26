import { t, translatedError } from '../../shared/i18n/index.ts';
import { stickerLink } from '../../shared/stickers/index.ts';
import {
  communityStickerPack,
  communityStickerPacks,
} from '../../shared/community-stickers/index.ts';
import type { CommunityStickerPack } from '../../shared/community-stickers/index.ts';
import type { SectionView, StickerSection } from '../stickers/index.ts';
import { firstSticker, packIcon, toolButton } from './glyphs.ts';
import type { SignedPerform } from './public-api.ts';

/**
 * The community packs of the signed-in account (26/12/2026): the ones it added
 * and the ones it manages. Owns their per-session list; changing a pack goes
 * through the community, which checks the role and the follow.
 */
export class CommunityPacks {
  private readonly perform: SignedPerform;
  private items: CommunityStickerPack[] | null = null;
  private loading = false;
  private generation = 0;
  constructor(perform: SignedPerform) {
    this.perform = perform;
  }
  clear(): void {
    this.generation++;
    this.items = null;
    this.loading = false;
  }
  /** Shelf sections of the known list; a first call starts reading it. */
  sections(): StickerSection[] {
    if (!this.items && !this.loading) this.refresh();
    return (this.items ?? [])
      .filter((pack) => pack.stickers.length)
      .map((pack) => this.section(pack));
  }
  /** Reads the list again and keeps showing the current one meanwhile. */
  refresh(): void {
    const generation = this.generation;
    this.loading = true;
    this.read().then(
      (items) => this.loaded(generation, items),
      // Without a public profile there are no packs; the panel stays usable.
      () => this.loaded(generation, this.items ?? []),
    );
  }
  private loaded(generation: number, items: CommunityStickerPack[]): void {
    if (generation !== this.generation) return;
    this.items = items;
    this.loading = false;
  }
  private async read(): Promise<CommunityStickerPack[]> {
    return communityStickerPacks(await this.perform('sticker-panel', {}));
  }
  /** Packs this account may add stickers to. */
  async managed(): Promise<CommunityStickerPack[]> {
    return (await this.read()).filter((pack) => pack.manages);
  }
  async include(community: string, sticker: string): Promise<void> {
    await this.perform('sticker-include', { id: community, sticker });
    this.refresh();
  }
  private section(pack: CommunityStickerPack): StickerSection {
    return {
      id: `community-${pack.community}`,
      label: pack.name,
      icon: () => packIcon(pack.name, firstSticker(pack.stickers)),
      draw: (view) => {
        const title = document.createElement('span');
        title.className = 'sticker-pack-title';
        title.textContent = pack.name;
        view.tools.replaceChildren(title);
        // A manager always sees the pack, so there is nothing to remove.
        if (!pack.manages)
          view.tools.append(
            toolButton(t('Remove pack'), () => void this.leave(pack, view)),
          );
        for (const id of pack.stickers) {
          const tile = view.tile(stickerLink('public', id));
          if (tile) view.grid.append(tile);
        }
      },
    };
  }
  private async leave(
    pack: CommunityStickerPack,
    view: SectionView,
  ): Promise<void> {
    if (
      !window.confirm(t('Remove the pack {0} from your stickers?', [pack.name]))
    )
      return;
    try {
      communityStickerPack(
        await this.perform('sticker-add', { id: pack.community, added: false }),
      );
      this.refresh();
      view.grid.replaceChildren();
      view.tools.replaceChildren();
      view.status.textContent = t(
        'Pack removed. It leaves the panel the next time you open it.',
      );
    } catch (error: unknown) {
      view.status.textContent =
        error instanceof Error
          ? translatedError(error.message)
          : t('Could not complete the operation.');
    }
  }
}
