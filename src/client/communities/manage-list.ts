import { t } from '../../shared/i18n/index.ts';
import {
  clearLoading,
  loadingPlaceholder,
} from '../loading-placeholder/index.ts';
import { communityElement as el } from './elements.ts';
import { manageButton, manageNote } from './manage-section.ts';

export interface ManagePage<T> {
  items: T[];
  next: string | null;
}
interface ListOptions<T> {
  read: (after: string | null) => Promise<ManagePage<T>>;
  row: (item: T) => HTMLElement;
  empty: string;
  /** Finished items fold under their own line, below the open ones. */
  past?: { title: string; is: (item: T) => boolean };
  signal: AbortSignal;
}
/** Open items must not hide on a later page behind finished ones. */
const pagesAtOnce = 10;

/** Loads a list as soon as it is shown; nobody presses "Load" to see it. */
export function manageList<T>(
  card: HTMLElement,
  options: ListOptions<T>,
): { reload: () => Promise<void> } {
  const open = el('div', '', 'manage-list'),
    past = el('details', '', 'manage-past'),
    summary = el('summary'),
    foot = el('div', '', 'manage-list-foot');
  past.append(summary);
  past.hidden = true;
  card.append(open, past, foot);
  let generation = 0,
    opened = 0,
    finished = 0;
  const usable = (current: number) =>
    current === generation && !options.signal.aborted;

  function place(item: T): void {
    if (options.past?.is(item)) {
      finished++;
      past.append(options.row(item));
    } else {
      opened++;
      open.append(options.row(item));
    }
  }
  function settle(next: string | null): void {
    past.hidden = finished === 0;
    summary.textContent = `${options.past?.title ?? ''} (${finished})`;
    foot.replaceChildren();
    if (next) foot.append(manageButton(t('View more'), () => void load(next)));
    else if (!opened) open.replaceChildren(manageNote(options.empty));
  }
  async function pages(after: string | null, current: number) {
    let next = after;
    for (let page = 0; page < (options.past ? pagesAtOnce : 1); page++) {
      const found = await options.read(next);
      if (!usable(current)) return undefined;
      found.items.forEach(place);
      next = found.next;
      if (!next) break;
    }
    return next;
  }
  async function load(after: string | null): Promise<void> {
    const current = ++generation;
    foot.replaceChildren(loadingPlaceholder('rows', t('Loading…')));
    try {
      const next = await pages(after, current);
      if (next !== undefined) settle(next);
    } catch {
      if (!usable(current)) return;
      foot.replaceChildren(
        manageNote(t('Could not load this list.')),
        manageButton(t('Try again'), () => void reload()),
      );
    } finally {
      if (usable(current)) clearLoading(foot);
    }
  }
  function reload(): Promise<void> {
    opened = finished = 0;
    open.replaceChildren();
    past.replaceChildren(summary);
    past.hidden = true;
    return load(null);
  }
  void reload();
  return { reload };
}
