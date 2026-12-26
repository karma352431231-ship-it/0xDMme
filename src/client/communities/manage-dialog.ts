import { t, translatedError } from '../../shared/i18n/index.ts';
import { communityElement as el } from './elements.ts';
import { manageButton } from './manage-section.ts';
import type { ManageTone } from './manage-section.ts';

export interface ManageDialogAction {
  label: string;
  tone?: ManageTone;
  work: () => Promise<void>;
  /** Asked again after each input; the button waits until it holds. */
  ready?: () => boolean;
}
export interface ManageForm {
  /** Rechecks which actions are ready. */
  changed: () => void;
  /** Says why something done inside the form did not work; null clears it. */
  failed: (error: unknown) => void;
  /** Ends when the dialog closes. */
  signal: AbortSignal;
}
export interface ManageDialogOptions {
  title: string;
  /** One sentence on what confirming does. */
  text?: string;
  signal: AbortSignal;
  /** Runs confirmed work; screens with a shared queue pass it here. */
  run: (work: () => Promise<void>) => Promise<void>;
  build?: (body: HTMLElement, form: ManageForm) => void;
  actions: ManageDialogAction[];
  /** Names the way out; "Cancel" unless leaving undoes nothing. */
  dismiss?: string;
}
let openDialogs = 0;
/** A form being filled in counts as a draft, so the app does not reload it. */
export function manageDialogOpen(): boolean {
  return openDialogs > 0;
}

/**
 * One decision at a time: a dialog states what will happen, collects only what
 * that action needs, keeps the form when it fails and closes when it succeeds.
 */
export function openManageDialog(options: ManageDialogOptions): void {
  if (options.signal.aborted) return;
  const dialog = el('dialog', '', 'manage-dialog'),
    body = el('div', '', 'manage-dialog-body'),
    status = el('p', '', 'manage-dialog-status'),
    bar = el('div', '', 'manage-dialog-bar'),
    lifetime = new AbortController();
  let busy = false;
  dialog.setAttribute('aria-label', options.title);
  status.setAttribute('role', 'status');
  const close = () => dialog.close();
  const buttons = options.actions.map((action) => ({
    action,
    button: manageButton(action.label, () => void confirm(action), {
      tone: action.tone ?? 'primary',
    }),
  }));
  function changed(): void {
    for (const { action, button } of buttons)
      button.disabled = busy || action.ready?.() === false;
  }
  function failed(error: unknown): void {
    status.textContent =
      error === null
        ? ''
        : error instanceof Error
          ? translatedError(error.message)
          : t('Could not complete the operation.');
  }
  async function confirm(action: ManageDialogAction): Promise<void> {
    if (busy || action.ready?.() === false) return;
    busy = true;
    status.textContent = '';
    changed();
    let done = false;
    await options.run(async () => {
      try {
        await action.work();
        done = true;
      } catch (error: unknown) {
        failed(error);
      }
    });
    busy = false;
    changed();
    if (done) close();
  }
  dialog.append(
    el('h2', options.title),
    ...(options.text ? [el('p', options.text, 'manage-dialog-text')] : []),
    body,
    status,
    bar,
  );
  bar.append(
    manageButton(options.dismiss ?? t('Cancel'), close, { tone: 'quiet' }),
    ...buttons.map(({ button }) => button),
  );
  options.build?.(body, { changed, failed, signal: lifetime.signal });
  dialog.addEventListener('input', changed);
  dialog.addEventListener('click', (event) => {
    // A stray click beside a form must not throw away what was typed.
    if (event.target === dialog && !options.build) close();
  });
  dialog.addEventListener('close', () => {
    openDialogs--;
    lifetime.abort();
    options.signal.removeEventListener('abort', close);
    dialog.remove();
  });
  options.signal.addEventListener('abort', close, { once: true });
  // Outside the screen, which redraws after a save, but inside the app theme.
  (document.querySelector('#app-shell') ?? document.body).append(dialog);
  openDialogs++;
  dialog.showModal();
  changed();
}
