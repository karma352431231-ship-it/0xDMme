import { t } from '../../shared/i18n/index.ts';
import { appRoute } from '../../shared/app-routes/index.ts';
import { navigateApp } from '../app-navigation/index.ts';

/** Whether the server said that nobody is signed in on this device. */
type Visitor = 'unknown' | 'signed-out' | 'connected';

/**
 * Signing in happens in one window over whatever the visitor was doing
 * (owner, 26/12/2026). It owns the window, which links open it and where the
 * person goes afterwards; the form inside keeps belonging to the account and
 * device modules. While the window is closed the form lives in the page.
 */
export class SignInWindow {
  private readonly options: {
    shell: () => HTMLElement | null;
    /** Puts the sign-in form, wallets and device code, inside the window. */
    mount: (host: HTMLElement) => void;
  };
  private visitor: Visitor = 'unknown';
  private dialog: HTMLDialogElement | null = null;
  private inPage: (() => void) | null = null;
  private destination: string | null = null;

  constructor(options: SignInWindow['options']) {
    this.options = options;
  }

  /** Known to be a visitor, so pages of an account have nothing to show. */
  get signedOut(): boolean {
    return this.visitor === 'signed-out';
  }

  /** The page's own copy of the form; an open window keeps the form instead. */
  place(mount: () => void): void {
    this.inPage = mount;
    if (!this.dialog) mount();
  }

  /** `destination` is where signing in leads; otherwise the person stays. */
  open(destination: string | null = null): void {
    const shell = this.options.shell();
    if (!shell || this.visitor === 'connected') return;
    this.destination = destination;
    if (this.dialog) return;
    const dialog = document.createElement('dialog'),
      close = document.createElement('button'),
      form = document.createElement('div');
    dialog.className = 'sign-in-window';
    dialog.setAttribute('aria-label', t('Sign in'));
    dialog.tabIndex = -1;
    close.type = 'button';
    close.className = 'icon-button sign-in-close';
    close.setAttribute('aria-label', t('Close'));
    close.innerHTML =
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>';
    form.className = 'account-section';
    dialog.append(close, form);
    close.addEventListener('click', () => dialog.close());
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) dialog.close();
    });
    dialog.addEventListener('close', () => this.closed(dialog));
    shell.append(dialog);
    this.dialog = dialog;
    this.options.mount(form);
    dialog.showModal();
    // The window itself takes the focus, so opening it marks no control.
    dialog.focus();
  }

  /** The first session read ended; without an answer nobody is signed out. */
  sessionRead(answered: boolean): void {
    if (answered && this.visitor === 'unknown') this.visitor = 'signed-out';
  }

  sessionChanged(connected: boolean): void {
    const { destination, dialog } = this;
    this.visitor = connected ? 'connected' : 'signed-out';
    if (!connected || !dialog) return;
    // The browser announces the closing later; the page needs the form now.
    dialog.close();
    this.closed(dialog);
    if (destination) navigateApp(destination);
  }

  /**
   * A visitor who follows a link to the account settings signs in first. A
   * link to one category, such as creating the public profile, continues
   * there; the others leave the person where they were.
   */
  bind(document: Document, window: Window): void {
    document.addEventListener(
      'click',
      (event) => {
        if (!this.signedOut || !plainClick(event)) return;
        const link = (event.target as Element).closest('a[href]');
        const href = link?.getAttribute('href') ?? '';
        const route = appRoute(href);
        if (route?.page !== 'settings') return;
        event.preventDefault();
        this.open(route.params.has('section') ? href : null);
      },
      { capture: true },
    );
    // Going back leaves the window's reason behind.
    window.addEventListener('hashchange', () => this.dialog?.close());
  }

  private closed(dialog: HTMLDialogElement): void {
    if (this.dialog !== dialog) return;
    this.dialog = null;
    this.destination = null;
    dialog.remove();
    this.inPage?.();
  }
}

function plainClick(event: MouseEvent): boolean {
  return (
    event.target instanceof Element &&
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey
  );
}
