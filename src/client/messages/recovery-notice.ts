import { t } from '../../shared/i18n/index.ts';
import type { PilotConversations } from '../openmls-pilot/index.ts';

/** Chat notice for a device that still needs the recovery code. One element is
 * kept, so frequent status updates never replace the button under a finger. */
export class RecoveryNotice {
  private element: HTMLElement | null = null;
  private readonly options: {
    protectedText?: Pick<PilotConversations, 'recovery'>;
    enterRecoveryCode?: () => void;
  };
  constructor(
    options: RecoveryNotice['options'],
    changed: (required: boolean) => void,
  ) {
    this.options = options;
    options.protectedText?.recovery.observe(changed);
  }
  /** Reports whether the notice owns the chat's status line now. */
  show(host: HTMLElement): boolean {
    if (!this.options.protectedText?.recovery.required) return false;
    const element = (this.element ??= this.create());
    if (element.parentElement !== host) host.replaceChildren(element);
    const strip = host.closest<HTMLElement>('.chat-feedback');
    if (strip) strip.dataset['state'] = 'notice';
    return true;
  }
  private create(): HTMLElement {
    const element = document.createElement('span');
    element.className = 'chat-recovery-notice';
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset['recoveryCodeOpen'] = '';
    button.textContent = t('Enter code');
    button.addEventListener('click', () => this.options.enterRecoveryCode?.());
    element.append(
      t('Enter your recovery code to open your messages here.'),
      ' ',
      button,
    );
    return element;
  }
}
