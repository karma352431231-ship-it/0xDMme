import type { QueueGate, QueueWakeup } from '../text-send/index.ts';
import { oldestRoot } from '../history-window/index.ts';
import { traceSendChecks } from '../chat-sync-diagnostics/index.ts';
import type {
  PrivateSendContext,
  SendWaitReason,
} from '../chat-sync-diagnostics/index.ts';
import { InlineMessageEditor } from '../message-inline-editor/index.ts';
import { encodeGroupText } from '../../shared/group-messages/index.ts';
import { verifyMessageRemovals } from '../message-removal-batch/index.ts';
import { decodeGroupText } from '../../shared/group-messages/index.ts';
import type { DailyText } from '../../shared/daily/index.ts';
import { t, translatedError } from '../../shared/i18n/index.ts';
import type { GroupController } from './controller.ts';
import type { GroupView } from './reader.ts';
import { groupMessageActions } from './message-actions.ts';
import type { GroupMessageActions } from './message-actions.ts';
import type { VoicePlayback } from '../voice-playback/index.ts';
import { GroupComposer } from './composer.ts';
import { groupMessageView } from './message-content.ts';
import type { GroupMessageView } from './message-content.ts';
import { HistoryReactions } from '../message-actions/index.ts';
import { renderViewOnce } from '../view-once-ui/index.ts';
import {
  openMessageMenu,
  reopenMessageMenu,
  closeMessageMenu,
} from '../message-menu/index.ts';
import { MessageDeletionSelection } from '../message-selection/index.ts';
import { MessageForwardSelection } from '../message-forward/index.ts';
import type { ForwardDirectory } from '../message-forward/index.ts';
import type { DailyView } from '../daily-text/index.ts';
import type { Peer } from '../../shared/contacts/index.ts';
import { AttachmentUi } from '../attachment-ui/index.ts';
import { placeVideoMessageMeta } from '../chat-video/index.ts';
import { emojiText } from '../emoji/index.ts';
import type { ExternalMediaConsent } from '../external-media/index.ts';
import { ExternalTextHistory } from '../external-media/index.ts';
import { showExternalVideos } from '../external-video/index.ts';
import { showGifText, gifUrls } from '../gif-search/index.ts';
import { renderStickerMessage, stickerDisplay } from '../stickers/index.ts';
import { checksIcon, messageChecks } from '../message-status/index.ts';
import {
  dayHeading,
  messageTime,
  withDayHeadings,
  messageRuns,
  messageExcerpt,
  replyQuote,
  markRuns,
} from '../message-presentation/index.ts';
import type { RunPlace } from '../message-presentation/index.ts';

import { GroupOutgoing } from './outgoing.ts';
import { PinnedBar, PendingPins } from '../message-pins/index.ts';
import { starredMessage, starMark } from '../message-stars/index.ts';
import type { ConversationStars } from '../message-stars/index.ts';
import { activePin } from '../daily-text/index.ts';
import { groupManager } from '../../shared/groups/index.ts';
import type { PendingGroupText } from './outgoing.ts';
import { GroupDeliveryTrace } from './delivery-trace.ts';
import type { GroupMemberPresentation } from './member-presentation.ts';
import { memberContactTrigger } from './member-contact.ts';

import {
  historyPosition,
  watchHistoryPosition,
  resetHistoryPosition,
  watchOlderHistory,
  watchCenteredHistory,
  revealMessage,
} from '../chat-ui/index.ts';
import type { CenteredHistoryScroll } from '../chat-ui/index.ts';
import type { OlderHistory } from '../chat-ui/index.ts';
interface ChatOptions {
  controller: Pick<
    GroupController,
    | 'selected'
    | 'historyPending'
    | 'views'
    | 'olderAvailable'
    | 'mediaPreviews'
    | 'media'
    | 'edit'
    | 'removeMessages'
    | 'ownRemovalDone'
    | 'mediaReady'
    | 'compose'
    | 'sendPending'
    | 'composeText'
    | 'sendGroupDrafts'
    | 'react'
    | 'pin'
    | 'stageMedia'
    | 'draftMedia'
    | 'openViewOnce'
    | 'searchFocused'
  >;
  account: () => string | undefined;
  playback: VoicePlayback;
  externalMedia?: ExternalMediaConsent | undefined;
  isBusy: () => boolean;
  sendReady?: (() => boolean) | undefined;
  textGate?: (() => QueueGate) | undefined;
  sendChanged?: (() => void) | undefined;
  sendBlockers?: (() => readonly SendWaitReason[]) | undefined;
  members: Pick<
    GroupMemberPresentation,
    'name' | 'label' | 'sender' | 'contactCandidate' | 'offerContact'
  >;
  visibleGroup: () => string | null;
  reconcile: (group: string) => Promise<void>;
  operationRun: (
    work: () => Promise<void>,
    diagnostic?: PrivateSendContext,
  ) => Promise<boolean | 'deferred'>;
  run: (work: () => Promise<void>) => Promise<void>;
  reopen: (older?: boolean) => Promise<void>;
  centeredScroll?: CenteredHistoryScroll;
  select: () => void;
  report: (notice: string) => void;
  status: () => void;
  peers?: () => readonly Peer[];
  forwarding?: ForwardDirectory;
  forward?: (view: DailyView<GroupMessageView>, peer: string) => Promise<void>;
  flushForward?: () => Promise<void>;
  stars?: ConversationStars;
}
/** Owns the mounted conversation's bubbles, composer and media resources.
 * Persistence, verified reads and group authority stay in the controller. */
export class GroupChatView {
  private readonly options: ChatOptions;
  private readonly outgoing = new GroupOutgoing();
  private readonly delivery = new GroupDeliveryTrace();
  private readonly composer: GroupComposer;
  private readonly reactions: HistoryReactions<GroupMessageView>;
  private readonly pinned = new PinnedBar((id) => this.revealLoaded(id));
  private readonly pendingPins = new PendingPins();
  private readonly editor: InlineMessageEditor<GroupView>;
  private readonly deletion: MessageDeletionSelection<GroupView>;
  private readonly forwarding: MessageForwardSelection<GroupMessageView> | null;
  private host: HTMLElement | null = null;
  private acceptanceFrame: number | null = null;
  private readonly attachments: Pick<AttachmentUi, 'render'>;
  private readonly messageActions: GroupMessageActions;
  private readonly externalRows = new ExternalTextHistory();
  private externalAbort = new AbortController();
  private older: { stop: AbortController; watch: OlderHistory } | null = null;
  constructor(options: ChatOptions) {
    this.options = options;
    this.composer = new GroupComposer({
      controller: options.controller,
      playback: options.playback,
      externalMedia: options.externalMedia,
      account: options.account,
      isBusy: options.isBusy,
      sendReady: options.sendReady,
      textGate: options.textGate,
      sendChanged: options.sendChanged,
      sendBlockers: options.sendBlockers,
      run: options.run,
      operationRun: options.operationRun,
      reopen: () => options.reopen(),
      report: options.report,
      changed: () => {
        this.renderHistory();
        options.status();
      },
      progress: {
        sending: (id) => this.delivery.step('sending', id),
        accepted: (id) => this.accepted(id),
      },
      draftChanged: (draft, phase) => {
        this.outgoing.update(draft, phase);
        if (phase !== 'save-failed')
          this.delivery.step(
            phase === 'admitted' ? 'admitted' : 'staged',
            draft.id,
          );
        this.renderHistory();
      },
    });
    this.attachments = this.composer.media;
    this.editor = new InlineMessageEditor({
      run: options.run,
      save: async (view, text) => {
        await options.controller.edit(
          view,
          encodeGroupText({ ...groupMessageView(view).content, text }),
        );
        await options.reopen();
      },
    });
    this.deletion = new MessageDeletionSelection(options.run, {
      group: true,
      remove: (views) => this.removeAndVerify(views),
    });
    this.reactions = new HistoryReactions<GroupMessageView>({
      action: (label, work) => this.button(label, work),
      send: async (view, emoji, id) => {
        await options.controller.react(view, emoji, id);
        await options.reopen();
      },
    });
    this.forwarding =
      options.forwarding && options.forward
        ? new MessageForwardSelection({
            history: () => this.node('[data-group-history]'),
            views: () =>
              options.controller.views
                .map(groupMessageView)
                .filter((v) => !v.content.viewOnce),
            signal: () => this.externalAbort.signal,
            directory: options.forwarding,
            run: options.run,
            stage: options.forward,
            flush: options.flushForward ?? (() => Promise.resolve()),
          })
        : null;
    this.messageActions = {
      run: options.run,
      choose: (mode, view) => {
        if (mode === 'reply') return this.composer.reply(view);
        this.deletion.clear();
        this.forwarding?.clear();
        this.editor.begin(view.id);
      },
      picker: this.composer.picker,
      peers: options.peers ?? (() => []),
      forwardAllowed: () => !!options.forwarding?.contacts().length,
      writable: () =>
        !!options.controller.selected && !options.controller.selected.localOnly,
      forward: (view) => {
        this.editor.dismiss();
        this.deletion.clear();
        this.forwarding?.start(groupMessageView(view));
      },
      react: (view, emoji) =>
        this.reactions.change(groupMessageView(view), emoji),
      // The owner and administrators pin for the whole group.
      canPin: () => {
        const group = options.controller.selected,
          account = options.account();
        return (
          !!group &&
          !group.localOnly &&
          !!account &&
          groupManager(group.state, account)
        );
      },
      // Shown at once; storing and sending never reopen the history, which
      // hid the chat while it ran (12/11/2026).
      pin: (view, until) =>
        this.pendingPins.run({
          id: view.id,
          until,
          store: () => options.controller.pin(view, until),
          repaint: () => this.renderHistory(),
        }),
      project: (view) => this.projected(view),
      star: (view) => {
        const stars = options.stars;
        if (!stars) return undefined;
        return {
          starred: stars.starred(view.id),
          // The star shows at once; the vault save follows (12/11/2026).
          toggle: async () => {
            const saving = stars.toggle(
              starredMessage(
                groupMessageView(view),
                view.groupId,
                t('Message'),
              ),
            );
            this.renderHistory();
            try {
              await saving;
            } finally {
              this.renderHistory();
            }
          },
        };
      },
      remove: (view) => {
        this.editor.dismiss();
        this.forwarding?.clear();
        this.deletion.begin(view.id);
        return Promise.resolve();
      },
    };
  }

  status(trigger?: QueueWakeup): void {
    this.composer.status(trigger);
  }
  private accepted(id: string): void {
    this.delivery.step('accepted', id);
    const open = this.options.visibleGroup();
    const group = this.outgoing.accepted(id, performance.now(), open);
    if (!group || group !== open) return;
    this.scheduleAcceptance(group);
    if (this.outgoing.crowded(group))
      this.options
        .reconcile(group)
        .catch((error: unknown) => this.reportGroupError(error));
  }
  private scheduleAcceptance(group: string): void {
    if (this.acceptanceFrame !== null) return;
    this.acceptanceFrame = requestAnimationFrame(() => {
      this.acceptanceFrame = null;
      if (this.options.visibleGroup() === group) this.renderHistory();
    });
  }
  private cancelAcceptance(): void {
    if (this.acceptanceFrame === null) return;
    cancelAnimationFrame(this.acceptanceFrame);
    this.acceptanceFrame = null;
  }
  get sendPending(): boolean {
    return this.composer.sendPending;
  }
  retryRefused(): void {
    this.composer.retryRefused();
  }
  get recording(): boolean {
    return this.composer.recording;
  }
  canActivate(): boolean {
    return this.composer.canActivate();
  }
  closeActions(): void {
    this.editor.dismiss();
    closeMessageMenu(this.node('[data-group-history]'));
    this.deletion.clear();
    this.forwarding?.clear();
  }
  pauseActions(): void {
    closeMessageMenu(this.node('[data-group-history]'));
  }
  open(id: string): void {
    this.cancelAcceptance();
    closeMessageMenu(this.node('[data-group-history]'));
    if (this.recording)
      throw new Error(
        'Send or remove the voice preview before changing conversations.',
      );
    if (this.options.controller.selected?.state.groupId !== id)
      resetHistoryPosition(this.node('[data-group-history]'));
    this.options.select();
    this.composer.deselect();
    if (this.host) this.host.hidden = false;
  }
  deselect(): void {
    this.invalidateHistory();
    this.composer.deselect();
    if (this.host) this.host.hidden = true;
  }
  invalidateHistory(): void {
    this.cancelAcceptance();
    this.editor.clear();
    this.externalRows.clear();
    this.externalAbort.abort();
    this.externalAbort = new AbortController();
  }
  clearSession(): void {
    this.composer.reset();
    this.closeActions();
    this.pendingPins.clear();
  }
  leave(): void {
    this.pendingPins.clear();
    this.invalidateHistory();
    this.closeActions();
    this.composer.leave();
  }
  suspend(revoked: boolean): void {
    this.cancelAcceptance();
    this.composer.suspend(revoked);
    this.renderHistory();
  }
  bindBrowserLifetime(): void {
    this.composer.bindBrowserLifetime();
  }
  mount(container: HTMLElement): void {
    this.cancelAcceptance();
    this.host = container;
    this.composer.mount(container);
    this.watchOlder();
  }
  checkOlder(): void {
    this.older?.watch.check();
  }
  /** Scrolling to the top of the history reads one page further back. */
  private watchOlder(): void {
    this.older?.stop.abort();
    const history = this.node('[data-group-history]');
    if (!history) return;
    const stop = new AbortController(),
      controller = this.options.controller;
    if (this.options.centeredScroll)
      watchCenteredHistory(history, this.options.centeredScroll, stop.signal);
    this.older = {
      stop,
      watch: watchOlderHistory({
        history,
        button: this.node<HTMLButtonElement>('[data-group-older]'),
        available: () =>
          !controller.historyPending &&
          !controller.searchFocused &&
          controller.olderAvailable,
        ready: () => !this.options.isBusy(),
        conversation: () => controller.selected?.state.groupId ?? null,
        oldest: () => oldestRoot(controller.views),
        load: async () => {
          const group = controller.selected?.state.groupId,
            shown = oldestRoot(controller.views);
          await this.options.run(() => this.options.reopen(true));
          const reached = oldestRoot(controller.views);
          return (
            controller.selected?.state.groupId === group &&
            reached !== null &&
            (shown === null || reached < shown)
          );
        },
        signal: stop.signal,
      }),
    };
  }
  private node<T extends HTMLElement>(selector: string): T | null {
    return this.host?.querySelector<T>(selector) ?? null;
  }
  /** The pinned strip sits above the history of the open group. */
  private showPinned(history: HTMLElement): void {
    const thread = history.closest('.chat-thread');
    if (thread && this.pinned.element.nextElementSibling !== thread)
      thread.before(this.pinned.element);
    this.pinned.update(
      this.options.controller.views.map((view) => this.projected(view)),
    );
  }
  /** Star marks follow the shown rows; the menu repaints once they load. */
  private loadStars(): void {
    const stars = this.options.stars,
      group = this.options.controller.selected;
    if (!stars || !group || group.localOnly) return;
    stars
      .load(
        group.state.groupId,
        this.options.controller.views.map((view) => view.id),
      )
      .then(
        (changed) => {
          if (changed && this.options.controller.selected === group)
            this.renderHistory();
        },
        // An unread star only shows "Star" in the menu until the next render.
        () => undefined,
      );
  }
  /** The message as shown, with a pin chosen here but not yet read back. */
  private projected(view: GroupView): DailyView<GroupMessageView> {
    return this.pendingPins.apply([groupMessageView(view)])[0]!;
  }
  /** Marks a message of the loaded window: a pinned or quoted original. */
  private revealLoaded(id: string): void {
    const group = this.options.controller.selected?.state.groupId;
    void revealMessage(id, {
      row: (target) =>
        this.node('[data-group-history]')?.querySelector<HTMLElement>(
          `article[data-group-message="${CSS.escape(target)}"]`,
        ) ?? null,
      older: { available: () => false, load: () => Promise.resolve(false) },
      valid: () => this.options.controller.selected?.state.groupId === group,
    });
  }
  /**
   * Deletes the selected own messages in place, then reads the group so the
   * change index verifies the removal; the history stays shown throughout
   * (owner, 13/11/2026). A lost reply is settled by that read first.
   */
  private async removeAndVerify(views: readonly GroupView[]) {
    try {
      const results = await this.options.controller.removeMessages(views);
      this.renderHistory();
      return await verifyMessageRemovals(results, {
        refresh: () => this.options.reopen(),
        done: (id) => this.options.controller.ownRemovalDone(id),
      });
    } finally {
      this.renderHistory();
    }
  }
  private latestRows(): readonly GroupView[] | undefined {
    const { controller } = this.options;
    return controller.searchFocused ? undefined : controller.views;
  }
  renderHistory(): void {
    const history = this.node('[data-group-history]');
    if (!history) return;
    watchHistoryPosition(history, this.externalAbort.signal);
    if (this.options.controller.historyPending) {
      this.editor.clear();
      historyPosition(history);
      history.hidden = true;
      traceSendChecks(history, 'group');
      closeMessageMenu(this.node('[data-group-history]'));
      this.forwarding?.clear();
      this.deletion.clear();
      this.reactions.closeGate();
      this.pinned.clear();
      return;
    }
    const restoreScroll = historyPosition(history, this.latestRows());
    history.hidden = false;
    const runs = messageRuns(
      this.options.controller.views,
      (view) => view.sender,
      (view) => view.sentAt,
    );
    const rows = this.options.controller.views.map((view, index) => ({
      id: view.id,
      sentAt: view.sentAt,
      key: JSON.stringify([
        this.options.controller.searchFocused,
        view.text,
        view.hash,
        view.sender,
        this.options.members.name(view.sender),
        this.options.members.label(view.sender).wallet ?? '',
        // The author's name tops a run's first bubble; corners update in place.
        runs[index] === 'single' || runs[index] === 'start',
        view.localOnly,
        view.kind,
        view.unavailableMedia,
        view.edited,
        view.sentAt,
        // The menu offers Pin or Unpin, Star or Unstar.
        activePin(this.projected(view).pin),
        this.options.stars?.starred(view.id) ?? false,
      ]),
      render: (signal: AbortSignal) =>
        this.renderView(view, signal, runs[index] ?? 'single'),
    }));
    this.showPinned(history);
    this.loadStars();
    const menu = openMessageMenu(history);
    this.externalRows.render(
      history,
      [
        ...withDayHeadings(
          rows,
          (row) => row.sentAt,
          (day) => ({
            id: `day:${day.key}`,
            sentAt: undefined,
            key: `day:${day.label}`,
            render: () => dayHeading(day.label),
          }),
        ),
        ...this.pendingRows(),
        ...this.composer.pendingRows(
          new Set(this.options.controller.views.map((v) => v.id)),
        ),
      ],
      this.externalAbort.signal,
    );
    this.delivery.rendered(
      this.options.controller.selected?.state.groupId ?? null,
      this.options.controller.views,
    );
    for (const view of this.options.controller.views) {
      const row = history.querySelector<HTMLElement>(
        `[data-group-message="${view.id}"]`,
      );
      if (row) this.renderDelivery(row, view);
    }
    markRuns(
      history,
      new Map(
        this.options.controller.views.map((view, index) => [
          view.id,
          runs[index] ?? 'single',
        ]),
      ),
    );
    this.reactions.reconcile(
      this.options.controller.views.map(groupMessageView),
      [],
    );
    this.forwarding?.update();
    this.updateEditor(history);
    this.deletion.update(
      history,
      this.options.controller.views
        .filter((v) => v.own && !v.localOnly)
        .flatMap((view) => {
          const row = [
            ...history.querySelectorAll<HTMLElement>('[data-group-message]'),
          ].find((r) => r.dataset['groupMessage'] === view.id);
          return row
            ? [
                {
                  message: view,
                  row,
                },
              ]
            : [];
        }),
    );
    this.composer.observed(history, this.options.controller.views);
    traceSendChecks(history, 'group');
    reopenMessageMenu(history, menu);
    restoreScroll();
    this.older?.watch.check();
  }
  private updateEditor(history: HTMLElement): void {
    const writable =
      !!this.options.controller.selected &&
      !this.options.controller.selected.localOnly;
    const rows = new Map(
      [...history.querySelectorAll<HTMLElement>('[data-group-message]')].map(
        (row) => [row.dataset['groupMessage'], row],
      ),
    );
    const targets = this.options.controller.views
      .filter(
        (view) =>
          writable &&
          view.own &&
          !view.localOnly &&
          view.kind === 'text' &&
          !groupMessageView(view).content.viewOnce,
      )
      .flatMap((view) => {
        const row = rows.get(view.id);
        return row
          ? [{ message: view, text: groupMessageView(view).content.text, row }]
          : [];
      });
    this.editor.update(targets);
  }
  private renderView(
    view: GroupView,
    mediaSignal: AbortSignal,
    run: RunPlace,
  ): HTMLElement {
    const article = document.createElement('article'),
      // The author's photo and name top the first bubble of a run.
      first = run === 'single' || run === 'start';
    article.className = view.own
      ? 'chat-message own'
      : 'chat-message group-incoming';
    article.dataset['groupMessage'] = view.id;
    article.dataset['message'] = view.id;
    article.dataset['run'] = run;
    const content = groupMessageView(view).content;
    const reactionPanel = this.reactions.mount(
      groupMessageView(view),
      mediaSignal,
    );
    this.appendAuthor(article, view, first);
    if (content.viewOnce) {
      renderViewOnce({
        host: article,
        id: view.id,
        own: view.own,
        metadata: content.viewOnce,
        signal: mediaSignal,
        current: () => article.isConnected && !mediaSignal.aborted,
        open: (diagnostic, media) =>
          this.options.controller.openViewOnce(
            view,
            content.viewOnce!,
            mediaSignal,
            { diagnostic, media },
          ),
      });
    } else if (view.kind === 'attachment') {
      this.attachments.render({
        article,
        deferOriginal: this.options.controller.searchFocused,
        imageOverlay: reactionPanel,
        caption: content.text,
        view: { id: view.id, text: view.text, peer: view.sender },
        signal: mediaSignal,
        load: (_media, thumbnail) =>
          this.options.controller.media(view, thumbnail),
        previews: this.options.controller.mediaPreviews(view),
        ready: (variant) =>
          this.options.controller.mediaReady(view.id, variant),
        run: this.options.run,
      });
      if (view.unavailableMedia.length) {
        const unavailable = document.createElement('p');
        unavailable.textContent = t(
          'Media unavailable in the remote vault. A downloaded copy may remain on this device.',
        );
        article.append(unavailable);
      }
    } else {
      const text = document.createElement('p');
      const display = stickerDisplay(this.options.externalMedia, mediaSignal);
      if (!renderStickerMessage(text, content.text, display)) {
        emojiText(text, content.text);
        this.renderExternal(article, text, content.text, mediaSignal);
      }
      article.append(text);
    }
    this.appendAnnotations(article, content);
    this.renderDelivery(article, view);
    if (view.localOnly) {
      const local = document.createElement('small');
      local.textContent = t(
        'Local copy · content unavailable in the remote vault',
      );
      article.append(local);
    }
    article.append(
      groupMessageActions({
        view,
        signal: mediaSignal,
        row: article,
        actions: this.messageActions,
      }),
    );
    if (!reactionPanel.parentNode) article.append(reactionPanel);
    return article;
  }
  private appendAnnotations(article: HTMLElement, content: DailyText): void {
    if (content.reply) {
      const original = this.options.controller.views.find(
        (v) => v.id === content.reply,
      );
      const quote = replyQuote(
        original
          ? {
              author: original.own
                ? t('You')
                : this.options.members.name(original.sender),
              excerpt: messageExcerpt(groupMessageView(original)),
              open: () => this.revealLoaded(original.id),
            }
          : { author: null, excerpt: null },
      );
      // Below the author's name, above the text.
      const name = article.querySelector(':scope > .group-sender-name');
      if (name) name.after(quote);
      else article.prepend(quote);
    }
    if (content.forwarded) {
      const label = document.createElement('small');
      label.textContent = t('Forwarded');
      article.append(label);
    }
  }
  private renderDelivery(article: HTMLElement, view: GroupView): void {
    article.querySelector('.message-meta')?.remove();
    const parts = metaParts(view);
    if (this.options.stars?.starred(view.id)) parts.unshift(starMark());
    if (!parts.length) return;
    const state = document.createElement('small');
    state.className = 'message-meta';
    state.append(...parts);
    placeVideoMessageMeta(article, state);
  }
  private renderExternal(
    article: HTMLElement,
    text: HTMLElement,
    value: string,
    mediaSignal: AbortSignal,
  ): void {
    if (!this.options.externalMedia) return;
    const settings = {
      privacy: this.options.externalMedia,
      signal: mediaSignal,
    };
    const gif = gifUrls(value).length;
    if (gif) {
      text.replaceChildren();
      showGifText(text, value, {
        ...settings,
        renderText: emojiText,
        enlarge: true,
      });
    }
    showExternalVideos(article, value, settings);
  }

  private pendingRows() {
    const group = this.options.controller.selected;
    if (!group) return [];
    return this.outgoing
      .rows(
        group.state.groupId,
        new Set(this.options.controller.views.map((v) => v.id)),
      )
      .map((text) => ({
        id: `pending:${text.id}`,
        key: JSON.stringify([
          'pending',
          text.text,
          text.failed,
          text.accepted !== null,
        ]),
        render: () => this.renderPendingText(text),
      }));
  }
  private renderPendingText(text: PendingGroupText): HTMLElement {
    const article = document.createElement('article');
    article.className = 'chat-message own';
    article.dataset['groupPending'] = text.id;
    if (text.accepted !== null) article.dataset['groupAccepted'] = '';
    const sender = document.createElement('strong');
    sender.textContent = t('You');
    const body = document.createElement('p');
    emojiText(body, decodeGroupText(text.text).text);
    const state = document.createElement('small');
    state.className = 'message-meta';
    if (text.failed) {
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'message-send-failed';
      retry.textContent = '✕';
      retry.title = t('chat.save-failed');
      retry.setAttribute(
        'aria-label',
        t('{0}. {1}', [t('chat.save-failed'), t('chat.retry-save')]),
      );
      retry.addEventListener('click', () => this.composer.retryTexts());
      state.append(retry);
    } else {
      const checks = messageChecks({
        own: true,
        delivery: 'accepted',
        read: false,
      })!;
      state.append(
        checksIcon(
          text.accepted === null
            ? { ...checks, label: t('message.sending') }
            : checks,
        ),
      );
    }
    this.appendAnnotations(article, decodeGroupText(text.text));
    article.append(sender, body, state);
    return article;
  }
  /** A new author, or a new day heading, shows the author again. */
  private appendAuthor(
    article: HTMLElement,
    view: GroupView,
    first: boolean,
  ): void {
    if (view.own) {
      const sender = document.createElement('strong');
      sender.textContent = this.options.members.name(view.sender);
      article.append(sender);
      return;
    }
    if (!first) return;
    article.classList.add('group-run-start');
    const [avatar, author] = this.options.members.sender(view.sender);
    if (!avatar || !author) return;
    if (this.options.members.contactCandidate(view.sender))
      memberContactTrigger(
        author,
        this.options.members.name(view.sender),
        () => {
          void this.options.run(() =>
            this.options.members.offerContact(view.sender),
          );
        },
      );
    article.append(avatar, author);
  }
  settleOutgoing(id: string, started: number): void {
    const selected = this.options.controller.selected;
    if (
      selected?.state.groupId !== id ||
      selected.localOnly ||
      this.options.controller.historyPending ||
      this.options.controller.searchFocused
    )
      return;
    const { settled, retired } = this.outgoing.verified(
      id,
      new Set(this.options.controller.views.map((view) => view.id)),
      started,
    );
    for (const message of settled) this.delivery.step('settled', message);
    for (const message of retired) this.delivery.step('retired', message);
    if (retired.length) this.renderHistory();
  }
  private reportGroupError(error: unknown): void {
    this.options.report(
      error instanceof Error
        ? translatedError(error.message)
        : t('Could not complete the group operation.'),
    );
    this.options.status();
  }
  resetTexts(): void {
    this.composer.reset();
    this.outgoing.clear();
  }
  private button(label: string, work: () => Promise<void>): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.addEventListener('click', () => {
      void this.options.run(work);
    });
    return button;
  }
  hint(): void {
    this.delivery.hint();
  }
}

/** Time, edit mark and checks, in the order private messages show them. */
function metaParts(view: GroupView): (Node | string)[] {
  const checks = messageChecks({
      own: view.own,
      ...(view.delivery ? { delivery: view.delivery } : {}),
      read: view.read ?? false,
    }),
    time = messageTime(view.sentAt),
    parts: (Node | string)[] = [];
  if (time) parts.push(time);
  if (view.edited) parts.push(t('Edited · '));
  if (checks)
    parts.push(
      checksIcon({
        ...checks,
        label: view.read
          ? t('Seen by recipients who share read receipts')
          : checks.label,
      }),
    );
  return parts;
}
