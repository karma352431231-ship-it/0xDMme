/**
 * The home page visitors see before signing in (25/12/2026). It owns its
 * text, pictures and the decision of when it appears. The sign-in card keeps
 * belonging to the account module: the page only gives it a place.
 */
import { welcomeMarkup } from './content.ts';
import { playRankingExample } from './ranking-example.ts';
import { playSealedExample } from './sealed-example.ts';
import { welcomeState } from './state.ts';
import type { SessionAnswer, WelcomeState } from './state.ts';

export { welcomeState } from './state.ts';
export type { SessionAnswer, WelcomeState } from './state.ts';
export { welcomeMarkup } from './content.ts';

export class Welcome {
  private readonly facts: Parameters<typeof welcomeState>[0];
  private current: WelcomeState = 'off';
  private page: HTMLElement | null = null;
  /** The animated examples run only while their page is on screen. */
  private scenes: AbortController | null = null;
  private readonly options: {
    shell: () => HTMLElement | null;
    firstVisit: boolean;
    /** The page may promise post-quantum protection only when this app uses it. */
    protectedMessaging: boolean;
    changed: (state: WelcomeState) => void;
  };
  constructor(options: Welcome['options']) {
    this.options = options;
    this.facts = {
      home: false,
      connected: false,
      localHistory: false,
      firstVisit: options.firstVisit,
      answer: 'waiting' satisfies SessionAnswer,
    };
  }
  get shown(): boolean {
    return this.current === 'shown';
  }
  /**
   * Any page change; `home` is false for pages and links with their own
   * content. The router arranges the workspace right after this, so
   * `changed` stays quiet: reacting here would still see the previous page.
   */
  routed(home: boolean): void {
    this.learn({ home });
  }
  sessionChanged(connected: boolean): void {
    // After a session existed, its end is a known signed-out state.
    this.update(
      connected ? { connected, answer: 'signed-out' } : { connected },
    );
  }
  /** The first session read ended; false when the server gave no answer. */
  sessionRead(answered: boolean): void {
    this.update({ answer: answered ? 'signed-out' : 'unknown' });
  }
  historyChanged(localHistory: boolean): void {
    this.update({ localHistory });
  }
  /** Moves the mounted sign-in card into the page, at the top of `host`. */
  mount(host: HTMLElement, signIn: HTMLElement): void {
    const page = document.createElement('div');
    page.className = 'welcome';
    page.innerHTML = welcomeMarkup(this.options.protectedMessaging);
    page.querySelector('[data-welcome-sign-in]')?.append(signIn);
    const links = document.getElementById('about-app-links');
    if (links instanceof HTMLTemplateElement)
      page
        .querySelector('[data-welcome-links]')
        ?.append(links.content.cloneNode(true));
    page
      .querySelector('[data-welcome-enter]')
      ?.addEventListener('click', () => {
        page.scrollIntoView({ block: 'start' });
        signIn
          .querySelector<HTMLElement>('[data-wallet-picker-toggle]')
          ?.focus({ preventScroll: true });
      });
    host.prepend(page);
    this.stopScenes();
    this.page = page;
    if (this.shown) this.startScenes();
  }
  private update(facts: Partial<Welcome['facts']>): void {
    if (this.learn(facts)) this.options.changed(this.current);
  }
  /** Returns whether the page appeared, left or started waiting. */
  private learn(facts: Partial<Welcome['facts']>): boolean {
    Object.assign(this.facts, facts);
    const previous = this.current;
    this.current = welcomeState(this.facts);
    const shell = this.options.shell();
    if (shell) shell.dataset['welcome'] = this.current;
    if (this.shown) this.startScenes();
    else this.stopScenes();
    return this.current !== previous;
  }
  private startScenes(): void {
    // Coming back, the router announces the page before mounting a new one.
    if (!this.page?.isConnected || this.scenes) return;
    this.scenes = new AbortController();
    const { signal } = this.scenes;
    const part = (name: string) =>
      this.page!.querySelector<HTMLElement>(`[data-welcome-${name}]`)!;
    playRankingExample(part('ranking'), signal);
    playSealedExample(part('sealed'), signal);
  }
  private stopScenes(): void {
    this.scenes?.abort();
    this.scenes = null;
  }
}
