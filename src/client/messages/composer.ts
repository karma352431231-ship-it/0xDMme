import { chatFileLimit } from '../../shared/attachments/index.ts';
import { decodeDailyText, encodeDailyText } from '../../shared/daily/index.ts';
import { t, translatedError } from '../../shared/i18n/index.ts';
import { AttachmentUi } from '../attachment-ui/index.ts';
import type { AttachmentSelection } from '../attachments/index.ts';
import {
  bindChatComposer,
  bindEmojiMenu,
  bindRecordGesture,
  showRecording,
  updateChatComposer,
  viewOnceEnabled,
} from '../chat-ui/index.ts';
import type { ComposerPanelStart } from '../chat-ui/index.ts';
import { dailyViews } from '../daily-text/index.ts';
import { EmojiPicker, emojiIntoComposer } from '../emoji/index.ts';
import type { ExternalMediaConsent } from '../external-media/index.ts';
import { GifSearch, gifMessageUrl, mountGifPane } from '../gif-search/index.ts';
import { stickerPane, stickerSelection } from '../stickers/index.ts';
import type { PublicStickerFile } from '../../shared/public-stickers/index.ts';
import { stickerReference } from '../../shared/stickers/index.ts';
import { prepareViewOnceSelection } from '../view-once-ui/index.ts';
import type { VoicePlayback } from '../voice-playback/index.ts';
import { VoiceRecording } from '../voice-recording/index.ts';
import type { MessageView, Messages } from './controller.ts';
import type { MediaSubmission } from './attachment-submissions.ts';

interface ComposerAvailability {
  peer: string | null;
  localOnly: boolean;
  /** The server no longer accepts this contact. */
  contactUnavailable?: boolean;
  authenticated: boolean;
  busy: boolean;
  draftAvailable?: boolean;
  mediaFull?: boolean;
  historyReady: boolean;
  callActive: boolean;
  textSendBlocked: boolean | undefined;
}
interface ComposerOptions {
  playback: VoicePlayback;
  controller: Pick<
    Messages,
    'compose' | 'composeAttachment' | 'composeViewOnce'
  >;
  availability: () => ComposerAvailability;
  signal: () => AbortSignal;
  externalMedia?: ExternalMediaConsent;
  run: (work: () => Promise<void>) => Promise<void>;
  prepare?: (work: () => Promise<void>) => Promise<void>;
  textChanged: () => void;
  report: (notice: string) => void;
  sendGif: (url: string) => Promise<void>;
  /** A personal sticker: an encrypted image file (24/11/2026). */
  sendSticker: (file: PublicStickerFile) => Promise<void>;
  call?: (peer: string) => Promise<void>;
}

/** Owns composition state and preview/recording resources; delivery stays in the message service. */
export class MessageComposer {
  private readonly options: ComposerOptions;
  private readonly attachments: AttachmentUi;
  private readonly voice: VoiceRecording;
  private readonly emoji = new EmojiPicker();
  private readonly gifs: GifSearch;
  private host: HTMLElement | null = null;
  private composing: { view: MessageView } | null = null;
  private focusRequested = false;
  private recordingPeer: string | null = null;
  private generation = 0;
  private bindings = new AbortController();
  readonly media: Pick<AttachmentUi, 'clearMedia' | 'render'>;
  readonly picker: Pick<EmojiPicker, 'choose'>;

  constructor(options: ComposerOptions) {
    this.options = options;
    this.attachments = new AttachmentUi(
      options.playback,
      () => this.update(),
      chatFileLimit,
    );
    this.voice = new VoiceRecording({
      changed: () => this.update(),
      completed: (selection) => this.recorded(selection),
    });
    this.gifs = new GifSearch(
      () =>
        options.externalMedia?.authorize('gifs', options.signal()) ??
        Promise.resolve(false),
      () =>
        AbortSignal.any([
          options.signal(),
          ...(options.externalMedia ? [options.externalMedia.signal] : []),
        ]),
    );
    this.media = {
      clearMedia: () => this.attachments.clearMedia(),
      render: (input) => this.attachments.render(input),
    };
    this.picker = { choose: (...args) => this.emoji.choose(...args) };
  }
  get recording(): boolean {
    return this.voice.active;
  }
  get voicePreview(): boolean {
    return !!this.attachments.selected?.voice;
  }
  get hasAttachment(): boolean {
    return this.attachments.selected !== null;
  }
  get acceptsQueuedText(): boolean {
    return (
      !this.voice.active &&
      !this.attachments.preparing &&
      !this.attachments.selected &&
      !viewOnceEnabled(this.node('[data-message-form]'))
    );
  }
  get text(): string {
    return this.node<HTMLTextAreaElement>('[data-message-text]')?.value ?? '';
  }

  private node<T extends HTMLElement>(selector: string): T | null {
    return this.host?.querySelector<T>(selector) ?? null;
  }
  private recorded(selection: AttachmentSelection): void {
    const state = this.options.availability();
    if (
      !state.authenticated ||
      !this.recordingPeer ||
      state.peer !== this.recordingPeer
    ) {
      selection.bytes.fill(0);
      return;
    }
    this.attachments.selectVoice(selection, this.recordingPeer);
    this.update();
  }
  update(): void {
    const state = this.options.availability();
    showRecording(this.node('[data-message-form]'), this.voice.state);
    updateChatComposer(this.node('[data-message-form]'), {
      blocked: !this.draftAvailable(state),
      unavailable: !!state.contactUnavailable,
      textSendBlocked: this.sendBlocked(state),
      recording: this.voice.active,
      attachment: this.hasAttachment,
    });
    const call = this.node<HTMLButtonElement>('[data-call-start]');
    if (call) call.disabled = !!state.contactUnavailable;
    this.focus();
    this.voiceButtons(state);
    const file = this.node<HTMLInputElement>('[data-attachment-file]');
    if (file)
      file.disabled =
        !this.draftAvailable(state) ||
        !state.historyReady ||
        this.attachments.preparing ||
        this.voice.active ||
        this.voicePreview;
  }
  private draftAvailable(state: ComposerAvailability): boolean {
    return (
      state.draftAvailable ??
      (!state.busy && state.historyReady && !!state.peer)
    );
  }
  private sendBlocked(state: ComposerAvailability): boolean | undefined {
    if (this.attachments.preparing || state.contactUnavailable) return true;
    return this.acceptsQueuedText ? state.textSendBlocked : state.mediaFull;
  }
  private voiceButtons(state: ComposerAvailability): void {
    const start = this.node<HTMLButtonElement>('[data-voice-record]');
    if (start)
      start.disabled =
        !this.draftAvailable(state) ||
        !state.historyReady ||
        this.voice.active ||
        this.attachments.preparing ||
        this.hasAttachment ||
        !state.peer ||
        state.callActive;
    const stop = this.node<HTMLButtonElement>('[data-voice-stop]');
    if (stop) {
      stop.hidden = !this.voice.active;
      stop.disabled = this.voice.state.phase === 'stopping';
    }
    const cancel = this.node<HTMLButtonElement>('[data-voice-cancel]');
    if (cancel) cancel.hidden = !this.voice.active;
  }
  private focus(): void {
    const input = this.node<HTMLTextAreaElement>('[data-message-text]');
    if (!this.focusRequested || !input || input.disabled) return;
    this.focusRequested = false;
    input.focus({ preventScroll: true });
  }
  reply(view: MessageView, visible: readonly MessageView[]): void {
    this.generation++;
    this.composing = { view };
    const original =
      dailyViews(visible).find((row) => row.id === view.id)?.content.text ??
      decodeDailyText(view.text).text;
    const label = this.node('[data-compose-context]');
    if (label)
      label.textContent = t('{0}: {1}', [
        t('Replying'),
        original.slice(0, 120),
      ]);
    const bar = this.node('[data-compose-bar]');
    if (bar) bar.hidden = false;
    const input = this.node<HTMLTextAreaElement>('[data-message-text]');
    input?.dispatchEvent(new Event('input'));
    this.focusRequested = true;
    this.focus();
  }
  clearContext(): void {
    this.generation++;
    this.composing = null;
    this.focusRequested = false;
    const label = this.node('[data-compose-context]');
    if (label) label.textContent = '';
    const bar = this.node('[data-compose-bar]');
    if (bar) bar.hidden = true;
    this.update();
  }
  queueText(accept: (text: string, reply: string | null) => void): boolean {
    const input = this.node<HTMLTextAreaElement>('[data-message-text]');
    if (!input?.value.trim()) return false;
    accept(input.value, this.composing?.view.id ?? null);
    input.value = '';
    this.clearContext();
    input.dispatchEvent(new Event('input'));
    // Keep typing: the chat and its keyboard stay as they were.
    input.focus({ preventScroll: true });
    return true;
  }
  /** Admission captures the current draft synchronously. A later edit or
   * conversation switch cannot alter it or be cleared by its completion. */
  takeSubmission(
    peer: string,
    accept: (input: MediaSubmission) => void,
  ): boolean {
    if (this.attachments.preparing)
      throw new Error('Processing attachments. Please wait.');
    const once = viewOnceEnabled(this.node('[data-message-form]'));
    if (!this.hasAttachment && !once) return false;
    this.checkMediaSubmission();
    const input = this.node<HTMLTextAreaElement>('[data-message-text]');
    if (!input || (!input.value.trim() && !this.hasAttachment)) return false;
    accept({
      peer,
      text: input.value,
      reply: this.composing?.view.id ?? null,
      viewOnce: once,
      selections: [...this.attachments.selectedBatch],
    });
    this.attachments.takeSelection();
    input.value = '';
    input.dispatchEvent(new Event('input'));
    this.clearContext();
    this.cancelRecording();
    this.closePicker();
    return true;
  }
  private checkMediaSubmission(): void {
    if (this.voice.active)
      throw new Error('Stop recording and check the preview before sending.');
  }
  /** Stages the text, with the first chosen file when there is one. Each file
   * is its own message: callers repeat while `hasAttachment` stays true, and
   * only the first carries the text and reply. */
  async save(peer: string | null): Promise<boolean> {
    if (this.voice.active)
      throw new Error('Stop recording and check the preview before sending.');
    const input = this.node<HTMLTextAreaElement>('[data-message-text]');
    if (!peer || !input || (!input.value.trim() && !this.hasAttachment))
      throw new Error(
        'Select a contact and write a message or choose an attachment.',
      );
    const generation = this.generation;
    await this.saveComposition(peer, input.value);
    if (
      generation !== this.generation ||
      this.options.availability().peer !== peer
    )
      return false;
    input.value = '';
    input.dispatchEvent(new Event('input'));
    this.clearContext();
    this.attachments.sent();
    this.cancelRecording();
    return true;
  }
  private async saveComposition(peer: string, text: string): Promise<void> {
    const { controller } = this.options;
    if (viewOnceEnabled(this.node('[data-message-form]')))
      return this.saveOnce(peer, text);
    if (this.attachments.selected)
      await controller.composeAttachment(
        peer,
        this.attachments.selected,
        encodeDailyText({
          text,
          reply: this.composing?.view.id ?? null,
          forwarded: false,
        }),
      );
    else
      await controller.compose(
        peer,
        encodeDailyText({
          text,
          reply: this.composing?.view.id ?? null,
          forwarded: false,
        }),
      );
  }
  private async saveOnce(peer: string, text: string): Promise<void> {
    await this.options.controller.composeViewOnce(
      peer,
      text,
      this.attachments.selected,
    );
  }
  /** Stages a personal sticker as its own attachment message. */
  async saveSticker(
    peer: string | null,
    localOnly: boolean,
    file: PublicStickerFile,
  ): Promise<void> {
    if (!peer || localOnly)
      throw new Error('Choose an authorized contact to send the sticker.');
    await this.options.controller.composeAttachment(
      peer,
      stickerSelection(file),
      encodeDailyText({ text: '', reply: null, forwarded: false }),
    );
  }
  async saveGif(
    peer: string | null,
    localOnly: boolean,
    url: string,
  ): Promise<void> {
    if (!peer || localOnly)
      throw new Error('Choose an authorized contact to send the GIF.');
    // A sticker is its link too, and never view-once (24/11/2026).
    const sticker = stickerReference(url) !== null;
    if (!sticker && !gifMessageUrl(url)) throw new Error('Invalid GIF.');
    if (!sticker && viewOnceEnabled(this.node('[data-message-form]'))) {
      const signal = this.options.signal();
      const file = await this.gifs.viewOnceClip(url, chatFileLimit);
      const selection = await prepareViewOnceSelection(file, chatFileLimit);
      try {
        signal.throwIfAborted();
        if (this.options.availability().peer === peer)
          await this.options.controller.composeViewOnce(peer, '', selection);
      } finally {
        selection.bytes.fill(0);
      }
      return;
    }
    await this.options.controller.compose(
      peer,
      encodeDailyText({ text: url, reply: null, forwarded: false }),
    );
  }
  clearAttachment(): void {
    this.attachments.clearSelection();
  }
  cancelRecording(): void {
    this.voice.cancel();
    this.recordingPeer = null;
  }
  stopRecording(notice?: string): Promise<void> {
    return this.voice.stop(notice);
  }
  closePicker(): void {
    this.emoji.close();
  }
  resetPicker(): void {
    this.emoji.reset();
  }
  pause(): void {
    this.emoji.close();
    if (this.voice.active)
      void this.voice.stop(
        t(
          'Navigation interrupted recording; the excerpt is preserved for review when returning to the conversation.',
        ),
      );
    this.attachments.clearMedia();
    this.attachments.pausePreview();
  }
  async checkRecordingAuthority(
    allowed: (peer: string) => Promise<boolean>,
  ): Promise<void> {
    if (!this.voice.active || !this.recordingPeer) return;
    const peer = this.recordingPeer,
      generation = this.generation;
    try {
      if (
        !(await allowed(peer)) &&
        generation === this.generation &&
        peer === this.recordingPeer
      )
        await this.voice.stop(
          t(
            'This conversation was blocked. The excerpt is preserved only as a local preview.',
          ),
        );
    } catch {
      // Revocation/session termination has its own immediate lifecycle event.
    }
  }
  dispose(): void {
    this.bindings.abort();
    this.clearContext();
    this.cancelRecording();
    this.attachments.clearSelection();
    this.attachments.clearMedia();
    this.emoji.reset();
    this.setPeer(null);
    this.host = null;
  }
  setPeer(peer: string | null): void {
    if (!this.host) return;
    if (peer) this.host.dataset['voicePeer'] = peer;
    else delete this.host.dataset['voicePeer'];
  }
  mount(host: HTMLElement): void {
    if (host !== this.host) this.generation++;
    this.bindings.abort();
    this.bindings = new AbortController();
    this.host = host;
    this.setPeer(this.options.availability().peer);
    this.attachments.mount(host, this.options.prepare ?? this.options.run);
    const form = this.node('[data-message-form]');
    if (form)
      bindChatComposer(form, () => {
        this.options.textChanged();
        this.update();
      });
    bindEmojiMenu(
      host,
      '[data-message-emoji]',
      (start) => this.openEmoji(start),
      this.bindings.signal,
    );
    this.bind('[data-compose-cancel]', () => this.clearContext());
    this.bind('[data-attachment-clear]', () => {
      if (!this.voice.active) this.voice.cancel();
    });
    this.bindVoice();
  }
  private bind(selector: string, handler: () => void): void {
    this.node(selector)?.addEventListener('click', handler, {
      signal: this.bindings.signal,
    });
  }
  private openEmoji(start: ComposerPanelStart): void {
    const input = this.node<HTMLTextAreaElement>('[data-message-text]'),
      // The panel hangs from the clip: the menu item that opened it hides.
      anchor =
        this.node('[data-chat-attachment]') ??
        this.node('[data-message-emoji]');
    if (!input || !anchor) return;
    const send = (url: string) =>
      void this.options.run(() => this.options.sendGif(url));
    void emojiIntoComposer(this.emoji, anchor, input, {
      panes: {
        gif: (host, close) => {
          mountGifPane(host, this.gifs, (url) => {
            close();
            send(url);
          });
        },
        sticker: stickerPane({
          chosen: send,
          file: (file) =>
            void this.options.run(() => this.options.sendSticker(file)),
          gifs: this.gifs,
          privacy: this.options.externalMedia,
        }),
      },
      start,
    }).catch(() => this.options.report(t('Could not open the emoji panel.')));
  }
  /** Whether the open conversation can start a voice call now. */
  get canCall(): boolean {
    const state = this.options.availability();
    return (
      !!state.peer &&
      !state.localOnly &&
      !state.contactUnavailable &&
      !!this.options.call
    );
  }
  /** Calls the open conversation; the header button and contact info share it. */
  startCall(): void {
    const state = this.options.availability();
    if (state.peer && this.canCall)
      void this.options.call?.(state.peer).catch((error: unknown) => {
        this.options.report(
          error instanceof Error
            ? translatedError(error.message)
            : t('Could not complete the operation.'),
        );
      });
  }
  private bindVoice(): void {
    this.bind('[data-call-start]', () => this.startCall());
    bindRecordGesture(this.node('[data-voice-record]'), {
      signal: this.bindings.signal,
      start: () => this.startRecording(),
      release: () => {
        if (this.voice.state.phase === 'recording') void this.voice.stop();
      },
    });
    this.bind('[data-voice-stop]', () => {
      void this.voice.stop();
    });
    this.bind('[data-voice-cancel]', () => this.cancelRecording());
  }
  private startRecording(): void {
    const state = this.options.availability();
    if (
      !this.draftAvailable(state) ||
      this.voice.active ||
      this.attachments.preparing ||
      this.hasAttachment ||
      !state.peer ||
      !state.authenticated ||
      state.callActive
    )
      return;
    this.recordingPeer = state.peer;
    void this.voice.start();
  }
}
