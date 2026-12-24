export { renderSearchReturn } from './search-return.ts';
export { watchCenteredHistory } from './centered-history.ts';
export type { CenteredHistoryScroll } from './centered-history.ts';
export { revealMessage } from './search-reveal.ts';
export type { RevealPorts } from './search-reveal.ts';
export {
  historyPosition,
  resetHistoryPosition,
  watchHistoryPosition,
} from './history-position.ts';
import { t } from '../../shared/i18n/index.ts';
import { sendOnEnter } from './enter.ts';
import { startTransientMenus } from '../transient-menu/index.ts';
import { pingChipMarkup, pingMarkup } from '../ping/index.ts';
import { menuIconMarkup } from '../menu-icons/index.ts';
import { bindComposerMenu } from './composer-menu.ts';
export { bindEmojiMenu } from './composer-menu.ts';
export type { ComposerPanelStart } from './composer-menu.ts';
import { bindViewOnceMode } from './view-once-mode.ts';
import { insideNativeApp } from '../native-app/index.ts';
export { viewOnceEnabled } from './view-once-mode.ts';

const icons = {
  back: '<path d="m14 6-6 6 6 6"/>',
  more: '<circle cx="12" cy="5" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="12" cy="19" r="1"/>',
  phone:
    '<path d="M7 3H4a1 1 0 0 0-1 1c0 9.4 7.6 17 17 17a1 1 0 0 0 1-1v-3l-5-2-2 2a15 15 0 0 1-7-7l2-2z"/>',
  emoji:
    '<circle cx="12" cy="12" r="9"/><path d="M8 14a4 4 0 0 0 8 0M8 9h.01M16 9h.01"/>',
  clip: '<path d="m8 12 7-7a3 3 0 0 1 4 4L9 19a5 5 0 0 1-7-7L12 2m-6 12 9-9"/>',
  image:
    '<rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8" cy="8" r="1"/><path d="m4 17 5-5 4 4 4-6 4 6"/>',
  file: '<path d="M13 3H5v18h14V9zM13 3v6h6"/>',
  sticker:
    '<path d="M21 12V6a3 3 0 0 0-3-3H6a3 3 0 0 0-3 3v12a3 3 0 0 0 3 3h6zM12 21v-6a3 3 0 0 1 3-3h6M8.5 9h.01M13.5 9h.01"/>',
  gif: '<rect x="3" y="5" width="18" height="14" rx="3"/><path d="M10.5 10h-2a1.5 1.5 0 0 0 0 4h2v-2M13 10v4M16 14v-4h2.5M16 12h2"/>',
  camera:
    '<path d="M4 8h3l2-3h6l2 3h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z"/><circle cx="12" cy="13" r="3.5"/>',
  once: '<circle cx="12" cy="12" r="9" stroke-dasharray="3 3"/><path d="m10 9 2-1v8m-2 0h4"/>',
  mic: '<rect x="9" y="2" width="6" height="13" rx="3"/><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3M8 22h8"/>',
  send: '<path d="m3 3 18 9-18 9 3-9zM6 12h15"/>',
  close: '<path d="m6 6 12 12M6 18 18 6"/>',
  trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
  stop: '<rect x="7" y="7" width="10" height="10" rx="2"/>',
  collapse: '<path d="M20 12H9M13 7l-5 5 5 5M4 5v14"/>',
} as const;

export { bindRecordGesture, showRecording } from './voice.ts';
export { sendOnEnter } from './enter.ts';
export { ChatAvatarPhoto } from './avatar-photo.ts';
export { ChatHistoryLoading } from './history-loading.ts';
export { watchOlderHistory } from './older-history.ts';
export type { OlderHistory } from './older-history.ts';

export function chatIcon(name: keyof typeof icons): string {
  return `<svg viewBox="0 0 24 24" aria-hidden="true">${icons[name]}</svg>`;
}

export function directChat(): string {
  return t('html.3b20f44af6d9', [
    chatIcon('back'),
    chatIcon('phone'),
    chatIcon('more'),
    chatCollapse(),
    chatComposer('message'),
    pingMarkup('hello', 'lg'),
    pingChipMarkup('salute', t('chat.encrypted-on-device')),
    menuIconMarkup('edit'),
    menuIconMarkup('shield'),
    menuIconMarkup('settings'),
    menuIconMarkup('refresh'),
  ]);
}

/** Desktop workspace control; hidden by CSS where the chat column cannot collapse. */
export function chatCollapse(): string {
  return t('html.266effed7cb6', [chatIcon('collapse')]);
}

/** Authored markup only. Account names and decrypted text never enter this template.
 * In the installed apps the clip moves to the left of the text field and a
 * camera button takes its place on the right (18/11/2026); browsers keep the
 * clip on the right. */
export function chatComposer(scope: 'message' | 'group' | 'public'): string {
  const form = {
    message: 'message-form',
    group: 'group-compose',
    public: 'public-compose',
  }[scope];
  const native = insideNativeApp();
  const attachment = t('html.bce6c8287808', [
    scope,
    chatIcon('emoji'),
    chatIcon('clip'),
    // Private and group chats accept 10 MB files; `@` DMs keep 3 MB (16/10/2026).
    t(scope === 'public' ? 'chat.attach-up-to-3mb' : 'chat.attach-up-to-10mb'),
    chatIcon('image'),
    chatIcon('file'),
    chatIcon('sticker'),
    chatIcon('gif'),
  ]);
  return t('html.46729037ae98', [
    form,
    scope !== 'public' ? t('html.2e7c749dbe8a', [chatIcon('close')]) : '',
    chatIcon('trash'),
    chatIcon('trash'),
    chatIcon('stop'),
    native ? attachment : '',
    scope,
    native ? t('html.427be620c0f9', [chatIcon('camera')]) : attachment,
    chatIcon('mic'),
    chatIcon('send'),
    chatIcon('once'),
    '',
  ]);
}

export function composerState(input: {
  text: string;
  attachment: boolean;
  recording: boolean;
  blocked: boolean;
}): { send: boolean; record: boolean; disabled: boolean } {
  const content = input.text.trim().length > 0 || input.attachment;
  return {
    send: content && !input.recording,
    record: !content && !input.recording,
    disabled: input.blocked || input.recording,
  };
}

export function updateChatComposer(
  form: HTMLElement | null,
  input: {
    blocked: boolean;
    recording: boolean;
    attachment: boolean;
    textSendBlocked?: boolean | undefined;
    /** The recipient can no longer receive anything; a kept draft stays visible. */
    unavailable?: boolean;
  },
): void {
  if (!form) return;
  const text = form.querySelector<HTMLTextAreaElement>('textarea');
  const state = composerState({ ...input, text: text?.value ?? '' });
  const send = form.querySelector<HTMLButtonElement>('[data-compose-send]');
  if (send) {
    send.hidden = !state.send;
    send.disabled = input.textSendBlocked ?? state.disabled;
  }
  const record = form.querySelector<HTMLElement>('[data-voice-record]');
  if (record) record.hidden = !state.record;
  const clear = form.querySelector<HTMLElement>('[data-attachment-clear]');
  if (clear) clear.hidden = !input.attachment;
  // Draft typing is local. Keep the keyboard/focus during background sync;
  // sending and media actions remain blocked until the verified history opens.
  if (text) text.disabled = input.recording || !!input.unavailable;
  form
    .querySelectorAll<HTMLButtonElement>(
      '[data-chat-attachment], [data-message-emoji], [data-group-emoji], [data-public-emoji], [data-attachment-kind], [data-compose-camera], [data-view-once]',
    )
    .forEach((button) => {
      button.disabled = state.disabled;
    });
  form.dataset['recording'] = String(input.recording);
}

export function bindChatComposer(form: HTMLElement, changed: () => void): void {
  const text = form.querySelector<HTMLTextAreaElement>('textarea');
  const resize = () => {
    if (text) {
      text.style.height = 'auto';
      text.style.height = `${Math.min(text.scrollHeight, 128)}px`;
    }
    changed();
  };
  text?.addEventListener('input', resize);
  keepComposerFocus(form, text);
  // Text, a photo or a voice preview: Enter sends whatever Enviar would send.
  if (text)
    sendOnEnter(text, () => {
      const send = form.querySelector<HTMLButtonElement>('[data-compose-send]');
      if (send && !send.hidden && !send.disabled) send.click();
    });
  bindComposerMenu(form);
  bindViewOnceMode(form, changed);
}

/** Send and emoji controls retain focus until their click operation owns the handoff: on touch keyboards that
 * closes the keyboard and shifts the layout under the finger mid-tap. The
 * click itself still fires and sends. */
function keepComposerFocus(
  form: HTMLElement,
  text: HTMLTextAreaElement | null,
): void {
  const controls = [
    form.querySelector<HTMLButtonElement>('[data-chat-attachment]'),
    form.querySelector<HTMLButtonElement>('[data-view-once]'),
    form.querySelector<HTMLButtonElement>('[data-compose-send]'),
    form.querySelector<HTMLButtonElement>(
      '[data-message-emoji], [data-group-emoji], [data-public-emoji]',
    ),
  ];
  for (const control of controls)
    for (const type of ['pointerdown', 'mousedown'] as const)
      control?.addEventListener(type, (event) => {
        if (text && document.activeElement === text) event.preventDefault();
      });
}

export function bindChatOptions(host: HTMLElement): void {
  startTransientMenus(host.ownerDocument);
}

/** Receipts never replace a bubble, its media, actions or reading position. */
export function updateMessageStates(
  history: HTMLElement | null,
  states: ReadonlyMap<string, HTMLElement>,
): void {
  history
    ?.querySelectorAll<HTMLElement>('[data-message]')
    .forEach((article) => {
      const previous = article.querySelector('.message-meta'),
        next = states.get(article.dataset['message'] ?? '');
      if (previous && next && !previous.isEqualNode(next))
        previous.replaceWith(next);
    });
}
