import { t } from '../../shared/i18n/index.ts';
import type { PublicProfile } from '../../shared/public-profile/index.ts';
import { searchProfiles } from '../public-mentions/index.ts';
import { communityElement as el } from './elements.ts';
import {
  manageButton,
  manageNote,
  manageRow,
  personAvatar,
} from './manage-section.ts';

/**
 * Finds a person by the start of their @name and shows the photo and name of
 * whoever was chosen. The action it feeds stays off until someone is chosen.
 */
export function personPicker(
  host: HTMLElement,
  options: { signal: AbortSignal; changed: () => void },
): () => PublicProfile | null {
  const wrap = el('div', '', 'person-picker'),
    label = el('label', t('Person')),
    input = el('input'),
    results = el('div', '', 'person-picker-results'),
    chosen = el('div', '', 'person-picker-chosen');
  input.type = 'search';
  input.maxLength = 31;
  input.placeholder = t('Search by @name');
  input.autocomplete = 'off';
  label.append(input);
  wrap.append(label, results, chosen);
  host.append(wrap);
  let selected: PublicProfile | null = null,
    timer: ReturnType<typeof setTimeout> | null = null,
    search = new AbortController();

  function choose(profile: PublicProfile | null): void {
    selected = profile;
    label.hidden = results.hidden = profile !== null;
    results.replaceChildren();
    chosen.replaceChildren();
    if (profile)
      chosen.append(
        manageRow({
          lead: personAvatar(profile, options.signal),
          label: `@${profile.handle}`,
          controls: [
            manageButton(t('Change'), () => choose(null), { tone: 'quiet' }),
          ],
        }),
      );
    else input.focus();
    options.changed();
  }
  function option(profile: PublicProfile): HTMLElement {
    const button = el('button', '', 'person-picker-option');
    button.type = 'button';
    button.append(
      personAvatar(profile, options.signal),
      el('span', `@${profile.handle}`),
    );
    button.addEventListener('click', () => choose(profile));
    return button;
  }
  async function find(query: string): Promise<void> {
    const current = (search = new AbortController());
    try {
      const found = await searchProfiles(
        query,
        AbortSignal.any([options.signal, current.signal]),
      );
      if (current.signal.aborted) return;
      results.replaceChildren(
        ...(found.length
          ? found.map(option)
          : [manageNote(t('No one found with this name.'))]),
      );
    } catch {
      if (!current.signal.aborted && !options.signal.aborted)
        results.replaceChildren(
          manageNote(t('Could not search. Keep typing to try again.')),
        );
    }
  }
  input.addEventListener('input', () => {
    if (timer !== null) clearTimeout(timer);
    search.abort();
    results.replaceChildren();
    const query = input.value.trim().replace(/^@/u, '');
    if (query.length >= 2) timer = setTimeout(() => void find(query), 250);
  });
  options.signal.addEventListener('abort', () => {
    if (timer !== null) clearTimeout(timer);
    search.abort();
  });
  return () => selected;
}
