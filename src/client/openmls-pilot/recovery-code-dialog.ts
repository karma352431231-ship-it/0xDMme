import { t } from '../../shared/i18n/index.ts';
import type { RecoveryCodeDraft } from './recovery-code.ts';

function button(label: string, action: () => void): HTMLButtonElement {
  const result = document.createElement('button');
  result.type = 'button';
  result.textContent = label;
  result.addEventListener('click', action);
  return result;
}

function paragraph(text: string): HTMLParagraphElement {
  const node = document.createElement('p');
  node.textContent = text;
  return node;
}

function dialog(title: string): HTMLDialogElement {
  const node = document.createElement('dialog');
  node.className = 'settings-pack card recovery-code-dialog';
  node.setAttribute('aria-label', title);
  const heading = document.createElement('h2');
  heading.textContent = title;
  node.append(heading);
  return node;
}

/** The row that ends every window: the way out, if there is one, comes first. */
function actions(...buttons: HTMLButtonElement[]): HTMLElement {
  const row = document.createElement('div');
  row.className = 'recovery-code-actions';
  buttons.at(-1)?.classList.add('primary');
  row.append(...buttons);
  return row;
}

/**
 * Shows the window until it closes. `required` keeps a window the account
 * cannot skip: the browser may close it with Escape or the back button even
 * when that is refused, so it opens again until the person answers.
 */
function open(
  node: HTMLDialogElement,
  signal: AbortSignal,
  finish: () => void,
  required: () => boolean = () => false,
): void {
  signal.throwIfAborted();
  const abort = () => node.close();
  node.addEventListener('cancel', (event) => {
    if (required()) event.preventDefault();
  });
  const closed = () => {
    if (required() && !signal.aborted && node.isConnected) {
      node.showModal();
      return;
    }
    node.removeEventListener('close', closed);
    signal.removeEventListener('abort', abort);
    node.remove();
    finish();
  };
  node.addEventListener('close', closed);
  document.body.append(node);
  try {
    node.showModal();
  } catch (error: unknown) {
    node.remove();
    throw error;
  }
  signal.addEventListener('abort', abort, { once: true });
}

export function showRestoreMessaging(
  restore: (code: string) => Promise<void>,
  signal: AbortSignal,
): Promise<boolean> {
  return new Promise((resolve) => {
    const node = dialog(t('Restore message history'));
    const form = document.createElement('form');
    const label = document.createElement('label');
    const input = document.createElement('input');
    input.type = 'password';
    input.required = true;
    input.maxLength = 43;
    input.autocomplete = 'off';
    input.spellcheck = false;
    label.append(t('Recovery code'), input);
    const status = paragraph('');
    status.setAttribute('aria-live', 'polite');
    const cancel = button(t('Cancel'), () => node.close());
    const submit = document.createElement('button');
    submit.type = 'submit';
    submit.textContent = t('Restore messages');
    let restored = false;
    function busy(value: boolean): void {
      input.disabled = value;
      submit.disabled = value;
      cancel.disabled = value;
    }
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (submit.disabled || signal.aborted) return;
      busy(true);
      status.textContent = '';
      void restore(input.value)
        .then(() => {
          restored = true;
          node.close();
        })
        .catch(() => {
          status.textContent = t(
            'Could not recover your messages. Check the code and try again.',
          );
          busy(false);
        });
    });
    node.addEventListener('cancel', (event) => {
      if (submit.disabled) event.preventDefault();
    });
    form.append(label, status, actions(cancel, submit));
    node.append(form);
    open(node, signal, () => {
      input.value = '';
      resolve(restored);
    });
  });
}

export function confirmRecoveryCodeReplacement(
  signal: AbortSignal,
): Promise<boolean> {
  return new Promise((resolve) => {
    const node = dialog(t('Replace recovery code'));
    let confirmed = false;
    node.append(
      paragraph(
        t(
          'After you save the new code, it replaces the previous one. Your account and message history stay the same. Keep your current code until the change is confirmed.',
        ),
      ),
      actions(
        button(t('Cancel'), () => node.close()),
        button(t('Continue'), () => {
          confirmed = true;
          node.close();
        }),
      ),
    );
    open(node, signal, () => resolve(confirmed));
  });
}

/**
 * Shown when the account has no code and this session cannot create one yet.
 * Resolves true once the person asks to confirm the wallet.
 */
export function requireWalletForCode(signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    const node = dialog(t('Step 2 of 2 · Save your recovery code'));
    let confirmed = false;
    node.append(
      paragraph(
        t(
          'Your account needs a recovery code before you can send messages. Confirm your wallet to create it.',
        ),
      ),
      actions(
        button(t('Confirm wallet'), () => {
          confirmed = true;
          node.close();
        }),
      ),
    );
    open(
      node,
      signal,
      () => resolve(confirmed),
      () => !confirmed,
    );
  });
}

/** The first code is a required setup step; a replacement can be cancelled. */
export function showRecoveryCode(input: {
  draft: RecoveryCodeDraft;
  firstSetup: boolean;
  signal: AbortSignal;
}): Promise<boolean> {
  const { draft, firstSetup, signal } = input;
  return new Promise((resolve, reject) => {
    const node = dialog(
      firstSetup
        ? t('Step 2 of 2 · Save your recovery code')
        : t('Save your new recovery code'),
    );
    const code = document.createElement('input');
    code.type = 'text';
    code.readOnly = true;
    code.autocomplete = 'off';
    code.spellcheck = false;
    code.setAttribute('aria-label', t('Recovery code'));
    code.value = draft.code;
    code.addEventListener('focus', () => code.select());
    const saved = document.createElement('input');
    saved.type = 'checkbox';
    const label = document.createElement('label');
    label.append(saved, t('I saved this recovery code.'));
    const status = paragraph('');
    status.setAttribute('aria-live', 'polite');
    let saving = false;
    let committed = false;
    const cancel = button(t('Cancel'), () => node.close());
    const submit = button(t('Save recovery code'), () => {
      if (saving || !saved.checked) return;
      setBusy(true);
      status.textContent = '';
      void draft
        .save()
        .then(() => {
          committed = true;
          node.close();
        })
        .catch(() => {
          status.textContent = firstSetup
            ? t('Could not save the code. Keep it and try again.')
            : t('Could not confirm the change. Keep both codes and try again.');
          setBusy(false);
        });
    });
    function setBusy(value: boolean): void {
      saving = value;
      cancel.disabled = value;
      submit.disabled = value || !saved.checked;
      saved.disabled = value;
    }
    saved.addEventListener('change', () => {
      submit.disabled = !saved.checked;
    });
    setBusy(false);
    node.addEventListener('cancel', (event) => {
      if (saving) event.preventDefault();
    });
    node.append(
      paragraph(
        t(
          'If you lose every authorized device, you will need this code and your wallet to recover your messages. Store the code somewhere safe.',
        ),
      ),
      code,
      label,
      status,
      firstSetup ? actions(submit) : actions(cancel, submit),
    );
    try {
      open(
        node,
        signal,
        () => {
          code.value = '';
          draft.close();
          resolve(committed);
        },
        () => firstSetup && !committed,
      );
    } catch (error: unknown) {
      code.value = '';
      draft.close();
      reject(
        error instanceof Error
          ? error
          : new Error('Recovery code window is unavailable.'),
      );
    }
  });
}
