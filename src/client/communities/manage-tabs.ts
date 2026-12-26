import { t } from '../../shared/i18n/index.ts';
import { communityElement as el } from './elements.ts';

export type ManageGroup =
  'general' | 'tags' | 'stickers' | 'moderation' | 'ownership';
const titles: Record<ManageGroup, string> = {
  general: t('General'),
  tags: t('Tags'),
  stickers: t('Stickers'),
  moderation: t('Moderation'),
  ownership: t('Ownership'),
};
// Saving re-renders the whole screen; the open tab survives that redraw.
let openGroup: ManageGroup = 'general';

/**
 * Community settings as tabs. Each group is built, and reads what it lists,
 * the first time its tab opens; groups this role cannot use are left out.
 */
export function manageGroups(
  host: HTMLElement,
  groups: Partial<Record<ManageGroup, (panel: HTMLElement) => void>>,
): void {
  const tabs = el('nav', '', 'community-manage-tabs');
  tabs.setAttribute('aria-label', t('Settings sections'));
  if (!groups[openGroup]) openGroup = 'general';
  const entries = (Object.keys(titles) as ManageGroup[]).flatMap((group) => {
    const mount = groups[group];
    if (!mount) return [];
    const button = el('button', titles[group]),
      panel = el('div', '', 'community-manage-panel');
    button.type = 'button';
    button.addEventListener('click', () => {
      openGroup = group;
      show();
    });
    tabs.append(button);
    return [{ group, button, panel, mount, mounted: false }];
  });
  function show(): void {
    for (const entry of entries) {
      const open = entry.group === openGroup;
      entry.button.setAttribute('aria-pressed', String(open));
      entry.panel.hidden = !open;
      if (!open || entry.mounted) continue;
      entry.mounted = true;
      entry.mount(entry.panel);
    }
  }
  host.append(tabs, ...entries.map((entry) => entry.panel));
  show();
}
