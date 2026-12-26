import { t } from '../../shared/i18n/index.ts';
import { communityElement as el } from './elements.ts';

/** `open` runs when the tab is chosen, for panels that read on demand. */
interface PageTab {
  label: string;
  node: HTMLElement;
  open?: () => void;
}

/**
 * Posts, stickers and "About and rules" as tabs of a community page. Without
 * anything besides the posts there are no tabs. Hidden panels stay mounted, so
 * switching keeps the list and its scroll position.
 */
export function communityPageTabs(
  host: HTMLElement,
  panels: {
    posts: HTMLElement;
    stickers: { node: HTMLElement; open: () => void } | null;
    about: HTMLElement | null;
  },
): void {
  const { posts, stickers, about } = panels;
  const list: PageTab[] = [
    { label: t('Posts'), node: posts },
    ...(stickers ? [{ label: t('Stickers'), ...stickers }] : []),
    ...(about ? [{ label: t('About and community rules'), node: about }] : []),
  ];
  if (list.length === 1) {
    host.append(posts);
    return;
  }
  const tabs = el('nav', '', 'community-page-tabs');
  tabs.setAttribute('aria-label', t('community.sections'));
  const buttons = list.map((tab, index) => {
    const button = el('button', tab.label);
    button.type = 'button';
    button.setAttribute('aria-current', String(index === 0));
    tab.node.hidden = index !== 0;
    button.addEventListener('click', () => {
      for (const other of list) other.node.hidden = other !== tab;
      for (const node of buttons)
        node.setAttribute('aria-current', String(node === button));
      tab.open?.();
    });
    return button;
  });
  tabs.append(...buttons);
  host.append(tabs, ...list.map((tab) => tab.node));
}
