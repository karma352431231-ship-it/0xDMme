import { t, translatedError } from '../../shared/i18n/index.ts';
import { stickerLink, stickerReference } from '../../shared/stickers/index.ts';
import {
  keepPublicSticker,
  stickerDisplay,
  stickerFigure,
} from '../stickers/index.ts';
import { communityElement as el } from './elements.ts';
import { manageButton } from './manage-section.ts';

interface ShowcaseOptions {
  /** Starts a post with the sticker attached; null when the reader cannot post. */
  post: ((link: string) => void) | null;
  signal: AbortSignal;
}

/** A pack sticker drawn as a plain picture; what a press does is the caller's. */
export function packSticker(
  id: string,
  signal: AbortSignal,
): HTMLElement | null {
  const reference = stickerReference(stickerLink('public', id));
  return (
    reference &&
    stickerFigure(reference, {
      ...stickerDisplay(undefined, signal),
      open: undefined,
    })
  );
}

/**
 * One sticker large, with what can be done with it, and the others as
 * thumbnails that take its place (owner's choice, 26/12/2026).
 */
export function stickerShowcase(options: ShowcaseOptions): {
  node: HTMLElement;
  show: (stickers: string[]) => void;
} {
  const node = el('div', '', 'sticker-showcase'),
    stage = el('div', '', 'sticker-showcase-stage'),
    picture = el('div', '', 'sticker-showcase-picture'),
    actions = el('div', '', 'sticker-showcase-actions'),
    status = el('p', '', 'community-sticker-status'),
    strip = el('div', '', 'sticker-showcase-strip'),
    thumbs = new Map<string, HTMLButtonElement>();
  let chosen: string | null = null;
  status.setAttribute('role', 'status');
  strip.setAttribute('role', 'group');
  strip.setAttribute('aria-label', t('Stickers'));
  picture.setAttribute('role', 'img');

  const save = manageButton(t('Save'), () => void keep(), {
    icon: 'bookmark',
    tone: 'primary',
  });
  actions.append(save);
  const { post } = options;
  if (post)
    actions.append(
      manageButton(
        t('Post with it'),
        () => {
          if (chosen) post(stickerLink('public', chosen));
        },
        { icon: 'message' },
      ),
    );
  stage.append(picture, actions, status);
  node.append(stage, strip);

  async function keep(): Promise<void> {
    if (!chosen) return;
    const sticker = chosen;
    save.disabled = true;
    status.textContent = '';
    try {
      await keepPublicSticker(sticker);
    } catch (error: unknown) {
      if (options.signal.aborted || chosen !== sticker) return;
      status.textContent =
        error instanceof Error
          ? translatedError(error.message)
          : t('Could not complete the operation.');
    } finally {
      save.disabled = false;
    }
  }
  function choose(id: string): void {
    chosen = id;
    status.textContent = '';
    picture.replaceChildren(packSticker(id, options.signal) ?? '');
    let place = 0;
    [...thumbs].forEach(([sticker, thumb], index) => {
      thumb.setAttribute('aria-pressed', String(sticker === id));
      if (sticker === id) place = index + 1;
    });
    picture.setAttribute(
      'aria-label',
      t('Sticker {0} of {1}', [place, thumbs.size]),
    );
  }
  function thumbnail(
    id: string,
    index: number,
    total: number,
  ): HTMLButtonElement {
    const button = el('button', '', 'sticker-showcase-thumb');
    button.type = 'button';
    button.setAttribute(
      'aria-label',
      t('Sticker {0} of {1}', [index + 1, total]),
    );
    button.append(packSticker(id, options.signal) ?? '');
    button.addEventListener('click', () => {
      choose(id);
      // On a phone the large picture may have scrolled out of sight.
      stage.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    });
    return button;
  }
  return {
    node,
    show(stickers) {
      node.hidden = !stickers.length;
      strip.hidden = stickers.length < 2;
      thumbs.clear();
      stickers.forEach((id, index) =>
        thumbs.set(id, thumbnail(id, index, stickers.length)),
      );
      strip.replaceChildren(...thumbs.values());
      const first = stickers[0];
      if (first === undefined) {
        chosen = null;
        picture.replaceChildren();
        return;
      }
      // The pack may be read again; the sticker being looked at stays.
      choose(chosen && thumbs.has(chosen) ? chosen : first);
    },
  };
}
