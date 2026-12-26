import { t } from '../../shared/i18n/index.ts';
import type { PublicProfile } from '../../shared/public-profile/index.ts';
import { showPublicAvatar } from '../public-media/index.ts';
import { settingsGlyph } from '../settings-ui/index.ts';
import type { SettingsGlyph } from '../settings-ui/index.ts';
import { communityAvatar } from './presentation.ts';
import { communityElement as el } from './elements.ts';

/**
 * The look of the community settings (26/12/2026): the same titled groups and
 * rows as the account settings, built with the DOM because rows carry names
 * people chose. Each feature keeps its own requests and state.
 */
function glyph(name: SettingsGlyph): HTMLElement {
  const node = el('span', '', 'manage-glyph');
  // Static authored markup; user text never enters it.
  node.innerHTML = settingsGlyph(name);
  return node;
}
export type ManageTone = 'plain' | 'primary' | 'quiet' | 'danger';
export function manageButton(
  label: string,
  work: () => void,
  options: { tone?: ManageTone; icon?: SettingsGlyph } = {},
): HTMLButtonElement {
  const { tone = 'plain', icon } = options,
    button = el(
      'button',
      '',
      `set-btn${tone === 'plain' ? '' : ` set-${tone}`}`,
    );
  button.type = 'button';
  if (icon) button.append(glyph(icon));
  button.append(el('span', label));
  button.addEventListener('click', work);
  return button;
}
/** An icon alone; `label` names what it does, including to whom. */
export function manageIconButton(
  icon: SettingsGlyph,
  label: string,
  work: () => void,
): HTMLButtonElement {
  const button = el('button', '', 'set-btn set-quiet set-icon');
  button.type = 'button';
  button.title = label;
  button.setAttribute('aria-label', label);
  button.append(glyph(icon));
  button.addEventListener('click', work);
  return button;
}
/** The explanation behind the info button: hover, keyboard focus or tap. */
function tip(subject: string, text: string): HTMLElement[] {
  const button = el('button', '', 'set-info'),
    bubble = el('span', text, 'set-tip');
  bubble.id = `manage-tip-${crypto.randomUUID()}`;
  bubble.setAttribute('role', 'tooltip');
  button.type = 'button';
  button.dataset['setInfo'] = '';
  button.setAttribute('aria-label', t('About {0}', [subject]));
  button.setAttribute('aria-describedby', bubble.id);
  button.setAttribute('aria-expanded', 'false');
  button.append(glyph('info'));
  return [button, bubble];
}
/** A titled group; the action that adds to it sits at the end of its title. */
export function manageSection(
  host: HTMLElement,
  options: { title: string; tip?: string; actions?: HTMLElement[] },
): HTMLElement {
  const section = el('section', '', 'set-group manage-section'),
    head = el('h2', '', 'set-group-title'),
    card = el('div', '', 'set-card');
  head.append(
    el('span', options.title),
    ...(options.tip ? tip(options.title, options.tip) : []),
    el('span', '', 'set-fill'),
    ...(options.actions ?? []),
  );
  section.append(head, card);
  host.append(section);
  return card;
}
export interface ManageRow {
  lead: HTMLElement;
  /** A name or a short label; a node when it links somewhere. */
  label: string | HTMLElement;
  /** Shorter second lines; empty entries are skipped. */
  meta?: (string | null)[];
  tip?: string;
  controls?: HTMLElement[];
}
export function manageRow(row: ManageRow): HTMLElement {
  const node = el('div', '', 'set-row manage-row'),
    main = el('span', '', 'set-main'),
    text = el('span', '', 'set-text'),
    label = el('span', '', 'set-label');
  if (typeof row.label === 'string') label.textContent = row.label;
  else label.append(row.label);
  text.append(label);
  for (const line of row.meta ?? [])
    if (line) text.append(el('span', line, 'set-meta'));
  main.append(row.lead, text);
  node.append(
    main,
    ...(row.tip && typeof row.label === 'string'
      ? tip(row.label, row.tip)
      : []),
  );
  if (row.controls?.length) {
    // One block, so a narrow row moves the actions together.
    const controls = el('span', '', 'manage-controls');
    controls.append(...row.controls);
    node.append(controls);
  }
  return node;
}
export function manageTile(icon: SettingsGlyph): HTMLElement {
  const tile = el('span', '', 'set-tile');
  tile.append(glyph(icon));
  return tile;
}
export function manageChip(
  text: string,
  tone: 'plain' | 'warn' | 'accent' = 'plain',
): HTMLElement {
  return el('span', text, `set-chip${tone === 'plain' ? '' : ` set-${tone}`}`);
}
export function manageNote(text: string): HTMLElement {
  return el('p', text, 'manage-empty');
}
export function personAvatar(
  profile: PublicProfile,
  signal: AbortSignal,
): HTMLElement {
  const avatar = communityAvatar(profile.handle);
  avatar.classList.add('person');
  if (profile.avatar)
    showPublicAvatar(avatar, {
      kind: 'avatar',
      target: profile.id,
      reference: profile.avatar,
      signal,
    });
  return avatar;
}
export function personLink(profile: PublicProfile): HTMLElement {
  const link = el('a', `@${profile.handle}`, 'manage-person');
  link.href = `#users?id=${profile.id}`;
  return link;
}
