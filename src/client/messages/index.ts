import type { PublicStickerFile } from '../../shared/public-stickers/index.ts';
import type { HistoryDirection } from '../history-window/index.ts';
import type { QueueWakeup } from '../text-send/index.ts';
import type { PrivateSendContext } from '../chat-sync-diagnostics/index.ts';
import {
  beginPrivateSend,
  traceSend,
  tracePrivateTextQueue,
  traceTextQueue,
  tracePrivateScheduler,
  privateSendBatch,
  resetPrivateSendDiagnostics,
} from '../chat-sync-diagnostics/index.ts';
import { UsefulStartup } from './useful-startup.ts';
import {
  assertRemovalBatch,
  verifyMessageRemovals,
} from '../message-removal-batch/index.ts';
import { networkAvailable } from '../connectivity/index.ts';
import { encodeGroupText } from '../../shared/group-messages/index.ts';
import type { AttachmentSelection } from '../attachments/index.ts';
import { stageForwardedMessage } from '../message-forward/index.ts';
import { expectedInterruption } from '../synchronization-work/index.ts';
import { awaitMessageWork } from './continuation.ts';
export { notificationMessages } from './notification.ts';
import { t, translatedError } from '../../shared/i18n/index.ts';
import { MessageContinuity } from './continuity.ts';
import { loadMessageDirectory } from './startup.ts';
import { MessageSynchronization } from './synchronization.ts';
import { AttachmentSubmissions } from './attachment-submissions.ts';
import { applyMessageAvailability } from './interaction-availability.ts';
import type { ChangeFollowupScope } from './change-followup.ts';
import { MessageLiveUpdates } from './live-updates.ts';
import { SelectedPreviewAdmission } from './preview-admission.ts';
import { ConversationActivity } from './activity.ts';
import { MessageWarmup } from './warmup.ts';
import { ConnectedConversationVisits } from './visits.ts';
import {
  historyWait,
  startHistoryLoad,
  traceChatSync,
} from '../chat-sync-diagnostics/index.ts';
import type { LoadTrace } from '../chat-sync-diagnostics/index.ts';
import {
  publishVerifiedConversationPreview,
  publishVerifiedPreviewReceipts,
} from './verified-previews.ts';
import { TextSendQueue } from '../text-send/index.ts';
import { ReceiptPreviews } from './receipt-previews.ts';
import { OutgoingTexts } from './outgoing-text.ts';
import { MessageHistoryUi } from './history-ui.ts';
import { bindMessageLifecycle } from './lifecycle.ts';
import {
  directChat,
  bindChatOptions,
  resetHistoryPosition,
} from '../chat-ui/index.ts';
import { shortAddress, displayName } from '../appearance/index.ts';
import {
  ContactInfoDialog,
  bindInfoTrigger,
} from '../conversation-info/index.ts';
import {
  MessageStars,
  StarredList,
  starredMessage,
} from '../message-stars/index.ts';
import type { ConversationStars } from '../message-stars/index.ts';
import {
  MediaGallery,
  MediaCatalogue,
  catalogueIdentity,
} from '../media-gallery/index.ts';
import { privateGallerySource } from './gallery-source.ts';
import { dailyViews } from '../daily-text/index.ts';
import type { HistoryUpdate } from '../message-visibility/index.ts';
import { mountPushSettings } from '../push-settings/index.ts';
import { soundSettings } from './settings.ts';
import { ConversationSearch } from './search.ts';
import type { SearchItem, SearchPage } from './search.ts';
import { revealMessage } from './search-reveal.ts';
import { showToast } from '../toast/index.ts';
import type { ConversationAction, ConversationEntry } from './directory.ts';
import { ConversationMenu } from './directory-menu.ts';
import { ContactDirectory, Contacts } from '../contacts/index.ts';
import { organizationActions } from './directory-actions.ts';
import { startGroups } from '../groups/index.ts';
import type { startRepresentatives } from '../representatives/index.ts';
import type { VoicePlayback } from '../voice-playback/index.ts';
import type { LiveEvent } from '../message-live/index.ts';
import { LiveMessages } from '../message-live/index.ts';
import type { LiveUpdate } from '../message-live/index.ts';
import { Daily } from '../daily/index.ts';
import type { PeerState } from '../daily/index.ts';
import type { DailyView } from '../daily-text/index.ts';
import type { ExternalMediaConsent } from '../external-media/index.ts';
import {
  NotificationSound,
  soundPreferenceKey,
  savePushSoundPreference,
} from '../notification-sound/index.ts';
import { encodeDailyText, pinText } from '../../shared/daily/index.ts';
import type { DailyPreferences } from '../../shared/daily/index.ts';
import type { AccountSession } from '../../shared/account/index.ts';
import type {
  Peer,
  AddressBookEntry,
  WalletContact,
} from '../../shared/contacts/index.ts';
import type {
  VaultAccess,
  VaultWorkOptions,
} from '../vault-authority/index.ts';
import type { VaultSync } from '../vault-sync/index.ts';
import { Messages } from './controller.ts';
import type { ConversationProjection, MessageView } from './controller.ts';
import { MessageDirectory } from './directory-controller.ts';
import type { ConversationPeer } from './directory-controller.ts';
import { MessageDirectoryUi } from './directory-ui.ts';
import { PeerPhotos } from './peer-photos.ts';
import { ProfileBroadcast } from './profile-broadcast.ts';
import { ConversationPreviewLoader } from '../conversation-preview/index.ts';
import { uploadStatus } from '../upload-progress/index.ts';
import { MessageComposer } from './composer.ts';
import { ContactAvailability } from './contact-availability.ts';
import { refusalReason, RefusedSends } from './refused-sends.ts';
import { RecoveryNotice } from './recovery-notice.ts';
import { ProtectedHistory } from './protected-history.ts';
import { accountProtectedPreviews } from './protected-previews.ts';
import { accountProtectedInstant } from './protected-instant.ts';
import { ProtectedMedia } from './protected-media.ts';
import { removeProtectedMessages } from './protected-removal.ts';
export function startMessages(
  access: VaultAccess,
  sync: VaultSync,
  options: {
    protectedText?: import('../openmls-pilot/index.ts').PilotConversations;
    protectedGroups?: import('../openmls-pilot/index.ts').PilotGroups;
    enterRecoveryCode?: () => void;
    externalMedia?: ExternalMediaConsent;
    calls?: { start: (peer: string) => Promise<void>; active: () => boolean };
    playback: VoicePlayback;
    openConversation: () => void;
    openContact: (contact: AddressBookEntry) => void;
    /** Add-contact editor prefilled with a group member's wallet. */
    addContact: (wallet: WalletContact, alias: string) => void;
    directoryChanged: (available: boolean) => void;
    unreadChanged?: (count: number) => void;
    publicSearch?: (query: string, after: string | null) => Promise<SearchPage>;
    directorySettled?: (session: AccountSession | null) => void;
    representatives?: ReturnType<typeof startRepresentatives>;
    liveEvent?: (event: LiveEvent) => void;
    liveState?: (connected: boolean) => void;
    sharedProfile: () =>
      import('../message-profile/index.ts').ProfileCard | null;
    preferences: () => DailyPreferences | null;
  },
) {
  const { playback, sharedProfile, preferences } = options;
  const contacts = new Contacts(access),
    daily = new Daily(access, sync);
  const sound = new NotificationSound();
  const agenda = new ContactDirectory(sync),
    menu = new ConversationMenu();
  // Accounts with an active status, from the status list the app already loads.
  let statusAuthors: ReadonlySet<string> = new Set();
  let externalAbort = new AbortController();
  let states = new Map<string, PeerState>();
  let navigatingToConversation = false;
  let directory: HTMLElement | null = null;
  const contactInfo = new ContactInfoDialog();
  const stars = new MessageStars(sync, () => session?.accountId),
    starredList = new StarredList(),
    gallery = new MediaGallery<MessageView>();
  const mediaCatalogue = new MediaCatalogue<MessageView>();
  const conversationStars: ConversationStars = {
    starred: (id) => stars.starred(id),
    load: (conversation, ids) => stars.load(conversation, ids),
    toggle: async (message) => {
      await stars.toggle(message);
    },
    showList: (conversation, open) =>
      void starredList.show({ read: () => stars.list(conversation), open }),
  };
  const searchPanel = new ConversationSearch(
    searchPage,
    openSearchResult,
    options.publicSearch,
  );
  let mounted: HTMLElement | null = null,
    selected: ConversationPeer | null = null,
    session: AccountSession | null = null,
    rows: readonly MessageView[] | null = null,
    generation = 0;
  let ordinaryRows: readonly MessageView[] | null = null;
  const protectedHistory: ProtectedHistory | undefined = options.protectedText
    ? new ProtectedHistory({
        read: (peer, before, signal) =>
          controller.openProtectedHistory(peer, before, signal),
        instant: (peer) =>
          protectedInstant?.page(peer) ?? Promise.resolve(null),
        available: () =>
          networkAvailable() &&
          conversationVisible('[data-direct-conversation]'),
        changed: () => {
          rows =
            protectedHistory?.combine(ordinaryRows, selected?.accountId) ??
            ordinaryRows;
          outgoing.observed(rows);
          mediaSubmissions.observed(selected?.accountId, rows);
          publishOpenRow();
          renderHistory();
        },
        failed: reportTextSaveError,
      })
    : undefined;
  const protectedInstant = accountProtectedInstant({
    access,
    pilot: options.protectedText,
    kept: (peers) => controller.keptProtectedPages(peers),
  });
  const protectedPreviews = accountProtectedPreviews({
    access,
    pilot: options.protectedText,
    read: (peer, signal) =>
      controller.protectedHistory(peer, null, signal, { latest: true }),
    kept: (peers) => controller.keptProtectedPages(peers),
    more: refreshDirectoryPreviews,
    early: (rows) => previews.anticipate(rows),
  });
  /** The open conversation publishes its own list row, from both formats. */
  function publishOpenRow(): void {
    const peer = selected?.accountId;
    if (!peer) return;
    protectedPreviews?.observe(
      peer,
      protectedHistory?.combine(null, peer) ?? null,
    );
    if (ordinaryRows) publishRows(ordinaryRows, { peer, latest: true });
  }
  function publishRows(
    shown: readonly MessageView[] | null,
    projection: ConversationProjection | undefined,
    update?: HistoryUpdate,
  ): void {
    publishVerifiedConversationPreview({
      rows: shown,
      ...(update ? { update } : {}),
      projection,
      previews,
      online: networkAvailable(),
      localOnly: selected?.localOnly ?? false,
      protectedRows: protectedPreviews,
    });
  }
  function resumeProtectedHistory(peer: string | null): void {
    if (networkAvailable() && !selected?.localOnly)
      protectedHistory?.verified(peer);
  }
  const protectedMedia =
    options.protectedText && protectedHistory
      ? new ProtectedMedia(access, options.protectedText, protectedHistory)
      : undefined;
  const recoveryNotice = new RecoveryNotice(options, recoveryChanged);
  let settingsHost: HTMLElement | null = null;
  let pushSettings: ReturnType<typeof mountPushSettings> | null = null;
  let message = t('Sign in and authorize this device to chat.');
  // Sent fraction of the attachment being uploaded, shown as a ring (16/10/2026).
  const uploadIndicator = uploadStatus();
  let uploading: number | null = null;
  function composerStatus(): void {
    composer.update();
  }
  const outgoing = new OutgoingTexts();
  const previewAdmission = new SelectedPreviewAdmission();
  let pendingRender = 0;
  const contactAvailability = new ContactAvailability(() => {
    composer.update();
  });
  const controller = new Messages(
    access,
    sync,
    (value, update, projection) => {
      pendingRender++;
      ordinaryRows = value;
      if (value) resumeProtectedHistory(projection.peer);
      rows = protectedHistory?.combine(value, selected?.accountId) ?? value;
      outgoing.observed(rows);
      mediaSubmissions.observed(selected?.accountId, rows);
      previewAdmission.observe({
        rows: value,
        projection,
        online: networkAvailable(),
        localOnly: selected?.localOnly ?? false,
      });
      publishRows(value, projection, update);
      renderHistory(update, projection.load);
    },
    {
      ...(options.protectedText
        ? { protectedText: options.protectedText }
        : {}),
      contacts: contactAvailability,
      recovery: () => synchronization.requestInbox('direct'),
      stale: () => synchronization.windowBehind('direct'),
      elsewhere: () => refreshDirectoryPreviews(),
      published: (value) => {
        outgoing.acknowledge(value);
        if (!mediaSubmissions.acknowledge(value)) renderHistory();
        void protectedHistory?.refresh().catch(reportTextSaveError);
      },
      verified: (peer, verifiedRows) =>
        publishVerifiedConversationPreview({
          rows: verifiedRows,
          projection: { peer, latest: true },
          previews,
          online: networkAvailable(),
          localOnly: false,
          protectedRows: protectedPreviews,
        }),
      receipt: (receipt) => {
        receiptPreviews.commit(receipt);
        if (
          receipt.views.some(
            (row) =>
              row.peer === selected?.accountId && row.relation?.type === 'edit',
          )
        )
          mediaCatalogue.revalidate();
      },
    },
  );
  const composer: MessageComposer = new MessageComposer({
    playback,
    controller,
    ...(options.externalMedia ? { externalMedia: options.externalMedia } : {}),
    signal: () => externalAbort.signal,
    availability: () => ({
      peer: selected?.accountId ?? null,
      localOnly: !!selected?.localOnly,
      contactUnavailable: contactUnavailable(),
      authenticated: session !== null,
      busy: synchronization.busy,
      draftAvailable: canCompose(),
      mediaFull: mediaSubmissions.full,
      historyReady: rows !== null,
      callActive: !!options.calls?.active(),
      textSendBlocked: canQueueText() ? textQueue.full : undefined,
    }),
    run,
    prepare: (work) => work().catch(reportTextSaveError),
    textChanged: () => {
      if (canQueueText() && composer.text) textQueue.deferBackground();
    },
    report: (notice) => {
      message = notice;
      status();
    },
    sendGif,
    sendSticker,
    ...(options.calls
      ? { call: (peer: string) => options.calls!.start(peer) }
      : {}),
  });
  const previews = new ConversationPreviewLoader({
    load: async (peers) => {
      protectedInstant?.prepare(peers);
      const ordinary = controller.directoryPreviews(peers);
      return protectedPreviews?.merge(peers, ordinary) ?? ordinary;
    },
    changed: renderContacts,
    available: () =>
      synchronization.backgroundReady && !synchronization.visibleUpdatePending,
    exclude: () =>
      previewAdmission.exclude(
        selected?.accountId ?? null,
        conversationVisible('[data-direct-conversation]'),
      ),
  });
  const receiptPreviews = new ReceiptPreviews({
    previews,
    excluded: () =>
      previewAdmission.exclude(
        selected?.accountId ?? null,
        conversationVisible('[data-direct-conversation]'),
      ),
    online: () => networkAvailable(),
    lookupAllowed: () => !startupWarmup.pending && !textQueue.pending,
    lookup: refreshDirectoryPreviews,
  });
  const groups = startGroups(access, sync, {
    ...(options.protectedGroups
      ? { protectedGroups: options.protectedGroups }
      : {}),
    externalMedia: options.externalMedia,
    playback,
    daily,
    run,
    runSend: runGroupSend,
    sendReady: () => synchronization.sendTurnReady,
    textGate: () => synchronization.textSendGate(),
    sendChanged: () => synchronization.resume(),
    sendBlockers: () =>
      synchronization.sendBlockers().filter((reason) => reason !== 'offline'),
    history: (work, settled) => synchronization.history(work, settled),
    metadataSchedule: {
      shouldYield: () => synchronization.interactiveSendPending,
      pending: () => synchronization.requestCounters('groups'),
    },
    changed: () => renderContacts(),
    peers: () => directoryData.peers.filter((p) => !p.localOnly),
    alias: (account) =>
      agenda.entries.find(
        (entry) =>
          entry.contact.accountId === account && !entry.contact.removed,
      )?.contact.alias ?? '',
    addContact: options.addContact,
    profile: (id) =>
      id === session?.accountId
        ? Promise.resolve(sharedProfile())
        : controller.knownProfile(id),
    forwarding: {
      contacts: () => forwardContacts(),
      profile: (id) =>
        id.startsWith('group:')
          ? Promise.resolve(null)
          : controller.knownProfile(id),
      more: () => directoryData.hasMore(networkAvailable()),
      loadMore: () => directoryData.refresh(true, networkAvailable()),
    },
    forward: (view, peer) =>
      forwardContent(view, peer, (thumbnail) => groups.media(view, thumbnail)),
    flushForward: () => flushForward(),
    organizationPeers: () => organizationIds(),
    searchConversation: (group) => searchPanel.openConversation(group),
    stars: conversationStars,
    isBusy: () => synchronization.busy,
    alert: () => sound.alert('group'),
    select: selectGroup,
  });
  const directoryData = new MessageDirectory({
    agenda,
    contacts,
    archivedPeers: (after, work) => controller.archivedPeers(after, work),
    availability: contactAvailability,
    changed: (peers) => {
      if (selected)
        selected =
          peers.find((peer) => peer.accountId === selected?.accountId) ??
          selected;
      renderContacts();
      composer.update();
    },
  });
  const peerPhotos = new PeerPhotos({
    scope: () => session?.accountId ?? null,
    load: (id) => controller.knownProfile(id),
    refresh: (id) => controller.refreshProtectedProfile(id),
  });
  const showPeerPhoto = (
    host: HTMLElement,
    peer: string,
    signal: AbortSignal,
    ready?: (url: string | null) => void,
  ) => peerPhotos.show(host, peer, signal, ready);
  const directoryUi = new MessageDirectoryUi({
    presented: (host, entries) => {
      directoryData.presented(host);
      previews.presented(
        host,
        entries.some((entry) => entry.kind === 'contact' && !!entry.preview),
      );
      groups.directoryPresented(
        host,
        entries.some((entry) => entry.kind === 'group'),
      );
      groups.previewPresented(
        host,
        entries
          .filter((entry) => entry.kind === 'group' && !!entry.preview)
          .map((entry) => entry.id),
      );
    },
    previews: previews.values,
    previewsFailed: () => previews.failed,
    peerPhoto: showPeerPhoto,
    snapshot: () => ({
      peers: directoryData.peers,
      selected,
      states,
      statusAuthors,
      session,
    }),
    agenda,
    daily,
    groups,
    menu,
    searchPanel,
    node,
    host: () => directory,
    contactActions,
    perform: performDirectoryAction,
    markNotificationsRead: async (id, kind) => {
      if (kind === 'group') await groups.dismissNotifications(id);
      else {
        await daily.dismissNotifications(id);
        await activity.refresh();
      }
    },
    openPeer: (peer) => {
      void requestPeer(peer);
    },
    openContact: options.openContact,
    openGroup: (group) => {
      void synchronization.open(() => groups.open(group));
    },
    changed: options.directoryChanged,
    unreadChanged: (count) => options.unreadChanged?.(count),
    presence: renderPresence,
  });
  const activity = new ConversationActivity({
    generation: () => generation,
    current: (current) => current === generation && !!session && connected(),
    peers: () =>
      directoryData.peers.map((peer) => ({
        id: peer.accountId,
        settings: directoryUi.contactOrganizationId(
          agenda.find(peer),
          peer.accountId,
        ),
        ...(peer.localOnly ? { localOnly: true } : {}),
      })),
    daily,
    readVisible: () => historyUi.markRead(daily),
    previous: () => states,
    publish: (next) => {
      states = next;
      renderContacts();
    },
    alert: () => sound.alert('direct'),
  });
  function selectGroup(): void {
    if (composer.recording || composer.voicePreview)
      throw new Error(
        'Send or remove the voice preview before changing conversations.',
      );
    synchronization.cancelOpening();
    selected = null;
    enterConversation();
    composer.clearContext();
    composer.clearAttachment();
    controller.select(null);
    renderHistory();
    const direct = node('[data-direct-conversation]');
    if (direct) direct.hidden = true;
    renderContacts();
  }
  const live = new LiveMessages({
    access,
    changed: () => {
      controller.setLiveConnected(live.current);
      continuity.changed();
      options.liveState?.(live.current);
      const label = node('[data-message-live]');
      if (label) label.textContent = live.notice;
      synchronization.resume();
    },
    event: (event) => liveUpdates.event(event),
  });
  const liveUpdates = new MessageLiveUpdates({
    selected: () => (groups.selected ? 'groups' : selected ? 'direct' : null),
    visible: () =>
      conversationVisible(
        groups.selected
          ? '[data-group-conversation]'
          : '[data-direct-conversation]',
      ),
    invalidate: (event) => {
      invalidateGroupAuthority(event);
      if (event === 'ready' || event === 'authorization')
        void checkVoiceAuthority();
      protectedRowsOutdated(event);
      hideLiveHistory(event);
    },
    appended: () => {
      controller.appended();
      protectedNews();
    },
    request: (update, work, scope) =>
      synchronization.request(update, work, scope),
    inbox: (scope) => synchronization.requestInbox(scope),
    receive: (scope) => synchronization.receive(scope),
    projection: (work, scope) => synchronization.requestProjection(work, scope),
    counters: (scope) => synchronization.requestCounters(scope),
    previews: refreshDirectoryPreviews,
    recipients: () => refusedSends.recipientsChanged(),
    external: (event) => options.liveEvent?.(event),
  });
  // Confirmed contacts get the new card after a profile change, not only on open.
  const profileBroadcast = new ProfileBroadcast({
    card: sharedProfile,
    peers: () =>
      directoryData.peers
        .filter((peer) => !peer.localOnly)
        .map((peer) => peer.accountId),
    share: (peer, card) => controller.shareProfile(peer, card),
    ready: () =>
      startupWarmup.ready &&
      !startupWarmup.pending &&
      !textQueue.pending &&
      !!session &&
      networkAvailable() &&
      document.visibilityState === 'visible' &&
      !synchronization.conversationWorkPending,
  });
  const synchronization: MessageSynchronization = new MessageSynchronization({
    state: () => ({
      generation,
      connected: connected(),
      session: !!session,
      online: networkAvailable(),
      visible: document.visibilityState === 'visible',
      suspended: continuity.suspended,
      liveConnecting: live.connecting,
      startupPending: usefulStartup.pending || startupWarmup.pending,
      textPending: textQueue.pending || mediaSubmissions.ready,
      interactiveSendPending:
        textQueue.working ||
        mediaSubmissions.ready ||
        groups.interactiveSendPending,
    }),
    status: (trigger) => {
      status(trigger);
      previews.resume();
    },
    visibleSettled: () => previews.resume(),
    resumeDirectory: () => usefulStartup.resume(),
    notice: (value) => {
      message = value;
    },
    complete: () => {
      if (
        !usefulStartup.pending &&
        !startupWarmup.pending &&
        !textQueue.pending
      )
        refreshDirectoryPreviews();
      announceSynchronized();
    },
    // The receiver already updated the list from its commit.
    receiptComplete: () => {
      receiptPreviews.settle();
      announceSynchronized();
    },
    renderPending,
    pause: () => {
      controller.pauseSynchronization();
      groups.pauseSynchronization();
    },
    preloadDirect: (signal, work) =>
      controller.synchronizeAll(signal, work, () => textQueue.awaitingSave),
    preloadGroups: (signal, work, turn) =>
      groups.synchronizeAll(signal, work, turn),
    unread: () => activity.refresh(),
    groupProjection: () => groups.counters(),
    presence: dailyTick,
    refresh,
    changes: refreshChangedSelected,
    changeMaintenance: [
      () => refreshContacts(),
      async () => {
        if (groups.selected) return;
        await groups.refreshDirectory();
        groupDirectoryMaintenance.queue();
      },
      async () => {
        contactsMore();
        await dailyTick();
      },
    ],
    periodic: periodicMessages,
    periodicWork: periodicMessageWork,
    pending: () => controller.pending(),
    sendPending: () => sendPending(),
  });
  const mediaSubmissions = new AttachmentSubmissions({
    available: () => synchronization.sendTurnReady && !continuity.suspended,
    blockers: () =>
      synchronization.sendBlockers().filter((reason) => reason !== 'offline'),
    run: (work, diagnostic) => synchronization.runSend(work, diagnostic),
    stage: (item) => controller.stageSubmission(item),
    send: (privateSend) =>
      sendPending({ priority: 'interactive', privateSend }),
    changed: (update) => {
      if (update === 'progress') return historyUi.renderSubmittedMediaStates();
      renderHistory();
      status();
    },
    failed: reportTextSaveError,
    followup: () => sendFollowup.queue(),
  });
  const sendFollowup = new MessageWarmup({
    available: () => synchronization.backgroundReady,
    run: (step) => synchronization.background(step),
    changed: () => synchronization.resume(),
    failed: reportTextSaveError,
    steps: [
      async () => {
        if (await synchronizeVisible({}, () => controller.savePins()))
          await historyUi.markRead(daily);
      },
      dailyTick,
    ],
  });
  const textQueue: TextSendQueue = new TextSendQueue({
    timing: (draft, stage) => {
      if (stage === 'enqueued') synchronization.admitDraft();
      tracePrivateTextQueue(draft.id, stage);
    },
    draftChanged: (draft, phase) => outgoing.update(draft, phase),
    save: (draft) => controller.queueText(draft),
    available: () =>
      networkAvailable() &&
      synchronization.sendTurnReady &&
      !mediaSubmissions.ready,
    observe: traceTextQueue,
    blockedBy: () =>
      mediaSubmissions.ready
        ? 'media-submission'
        : synchronization.textSendGate(),
    transmit: async (admitted) => {
      const privateSend = privateSendBatch();
      const result = await synchronization.admitSend(() => {
        admitted();
        return sendPending(
          { priority: 'interactive', privateSend },
          () => textQueue.awaitingSave,
        );
      }, privateSend);
      if (result === 'deferred')
        return { ok: false, deferred: true, more: true };
      return { ok: result, more: (await controller.pending()).length > 0 };
    },
    changed: () => {
      renderHistory();
      renderPending().catch(reportTextSaveError);
      status();
      synchronization.resume();
      if (!textQueue.pending) broadcastProfile();
    },
    failed: reportTextSaveError,
  });
  const refusedSends = new RefusedSends({
    pending: async () => (session ? controller.pending() : []),
    queues: [mediaSubmissions, outgoing, textQueue],
    groups,
    failed: reportTextSaveError,
  });
  const usefulStartup = new UsefulStartup({
    available: () =>
      synchronization.backgroundReady &&
      !synchronization.visibleUpdatePending &&
      !live.connecting,
    run: (step) => synchronization.directory(step),
    previews: async () => {
      const admitted = await previews.prepare(listedPeers());
      if (previews.failed) throw new Error('Could not complete the operation.');
      return admitted;
    },
    groups: () =>
      groups.refreshDirectory(false, controller.takeStartupIdentities()),
    groupPreviews: () =>
      groups.prepareDirectoryPreviews(
        () => synchronization.shouldYieldMaintenance,
      ),
    settled: () => {
      options.directorySettled?.(session);
      startupWarmup.resume();
      synchronization.resume();
    },
    failed: reportTextSaveError,
  });
  // The directory owner retains the remaining groups if an interactive send
  // arrives between items. Re-admission uses the existing maintenance gate.
  const groupDirectoryMaintenance = new MessageWarmup({
    available: () => !usefulStartup.pending && synchronization.backgroundReady,
    run: (step) => synchronization.background(step, 'group-directory'),
    changed: () => synchronization.resume(),
    failed: reportTextSaveError,
    steps: [
      async () => {
        if (
          !(await groups.finishDirectoryRefresh(
            () => synchronization.shouldYieldMaintenance,
          ))
        )
          return false;
      },
    ],
  });
  const startupWarmup: MessageWarmup = new MessageWarmup({
    available: () => !usefulStartup.pending && synchronization.backgroundReady,
    run: (step) => synchronization.background(step),
    changed: () => {
      synchronization.resume();
      broadcastProfile();
    },
    failed: (error) => {
      message =
        error instanceof Error
          ? translatedError(error.message)
          : t('Could not complete the operation.');
      status();
    },
    steps: [
      // Speculative SDK/store preparation must yield to a requested history.
      () => controller.initialize(),
      () => {
        groupDirectoryMaintenance.queue();
        contactsMore();
        return Promise.resolve();
      },
      async () => {
        const current = generation;
        await sendPending();
        if (current === generation) await controller.savePins();
      },
      dailyTick,
    ],
  });
  const continuity = new MessageContinuity({
    current: () => live.current,
    available: () => !!session && networkAvailable(),
    pause: suspend,
    stop: () => live.stop(),
    reconnect: () => live.retry(),
    check: () => requestRefresh('probe'),
  });
  const visits = new ConnectedConversationVisits<ConversationPeer>({
    connected: () =>
      live.current && networkAvailable() && !continuity.suspended,
    available: () => synchronization.presentationReady,
    backgroundReady: () => synchronization.backgroundReady,
    reusable: (peer) =>
      !peer.localOnly && controller.canRestore(peer.accountId),
    diagnostic: (peer, reason) =>
      traceChatSync(controller, peer.accountId, {
        event: 'navigation',
        reason,
        ...synchronization.reuseDiagnostics(),
        textPending: textQueue.pending,
      }),
    select: selectPeer,
    restore: () => controller.restoreSelected(),
    background: (step) => synchronization.background(step),
    check: async () => {
      await refreshChangedSelected();
      await historyUi.markRead(daily);
    },
    failed: () => controller.hide(),
  });
  /** The name the conversation list shows: saved alias, profile name, then the address. */
  const peerTitle = (peer: ConversationPeer) =>
    agenda.find(peer)?.contact.alias || peer.name || peer.address;
  /** Contact info for the open private conversation; each action keeps its owner. */
  function showContactInfo(): void {
    const peer = selected;
    if (!peer || groups.selected) return;
    const title = displayName(peerTitle(peer)),
      settingsId = directoryUi.settingsId(peer);
    contactInfo.show({
      title,
      address: peer.address,
      search: () => searchPanel.openConversation({ id: peer.accountId, title }),
      starred: () =>
        conversationStars.showList(
          peer.accountId,
          (message) => void revealSearchMatch(message.id, peer),
        ),
      media: {
        count: 0,
        summary: mediaCatalogue,
        open: () =>
          gallery.show({
            title,
            views: () => mediaCatalogue.views(),
            catalogue: mediaCatalogue,
            media: (view, thumbnail) => readMedia(view, thumbnail),
            open: (view) => openHistoricalMessage(peer, view.id, view.sequence),
          }),
      },
      edit: () => directoryUi.editSelected(),
      ...(composer.canCall ? { call: () => composer.startCall() } : {}),
      ...(peer.localOnly
        ? {}
        : {
            photo: (host: HTMLElement, signal: AbortSignal) =>
              showPeerPhoto(host, peer.accountId, signal),
            mute: {
              read: async () => (await daily.state(peer.accountId)).mutedUntil,
              apply: async (duration: number) => {
                await daily.mute(peer.accountId, duration, { settingsId });
                renderContacts();
              },
            },
          }),
    });
  }
  const historyUi = new MessageHistoryUi({
    openViewOnce: (view, metadata, signal, work) =>
      controller.openViewOnce(view.peer, view.id, metadata, {
        protected: view.transport === 'openmls',
        signal,
        ...work,
      }),
    receiptsVerified: (window) =>
      publishVerifiedPreviewReceipts({ ...window, previews }),
    peerPhoto: showPeerPhoto,
    node,
    context: () => ({
      selected,
      title: selected ? peerTitle(selected) : null,
      peers: directoryData.peers,
      session,
      calls: !!options.calls,
    }),
    visible: () => conversationVisible('[data-direct-conversation]'),
    signal: () => externalAbort.signal,
    attachments: composer.media,
    flush: flushForward,
    forwarding: {
      contacts: () => forwardContacts(),
      profile: (id) =>
        id.startsWith('group:')
          ? Promise.resolve(null)
          : controller.knownProfile(id),
      more: () => directoryData.hasMore(networkAvailable()),
      loadMore: () => directoryData.refresh(true, networkAvailable()),
    },
    mediaPreviews: (view) =>
      view.transport === 'openmls' && protectedMedia
        ? protectedMedia.previews(view)
        : controller.mediaPreviews(view),
    mediaReady: (message, variant) => controller.mediaReady(message, variant),
    media: readMedia,
    run,
    older: {
      available: () =>
        !!protectedHistory?.olderAvailable ||
        controller.olderAvailable(rootsShown()),
      ready: () => synchronization.historyReady,
      load: async () => {
        if (!protectedHistory?.olderAvailable) return loadOlder();
        await protectedHistory.older();
        return true;
      },
    },
    composerChanged: composerStatus,
    searchFocus: {
      active: () => controller.searchFocused,
      latest: () => {
        void run(async () => {
          controller.focusMessage(null);
          await synchronizeVisible();
        });
      },
    },
    centeredScroll: {
      available: (direction) => controller.canExtend(direction),
      load: loadCentered,
    },
    outgoing: () => outgoing.forPeer(selected?.accountId),
    submittedMedia: () => mediaSubmissions.forPeer(selected?.accountId),
    submissionMedia: (row, thumbnail, signal) =>
      controller.submissionMedia(row, thumbnail, signal),
    retryMedia: () => {
      if (!mediaSubmissions.retry() && networkAvailable())
        void run(async () => {
          await sendPending({ priority: 'interactive' });
          sendFollowup.queue();
        });
    },
    retryOutgoing: () => {
      outgoing.retry();
      textQueue.retry();
    },
    ...(options.externalMedia ? { externalMedia: options.externalMedia } : {}),
    stars: {
      starred: conversationStars.starred,
      load: conversationStars.load,
      // The star shows at once; the vault save follows (12/11/2026).
      toggle: async (view) => {
        const saving = conversationStars.toggle(
          starredMessage(view, view.peer, t('Message')),
        );
        renderHistory();
        try {
          await saving;
        } finally {
          renderHistory();
        }
      },
    },
    ...(options.representatives
      ? { representatives: options.representatives }
      : {}),
    actions: {
      action,
      picker: composer.picker,
      choose,
      edit: async (view, text) => {
        if (
          selected?.accountId !== view.peer ||
          selected.localOnly ||
          rows === null
        )
          throw new Error('Own message unavailable.');
        await controller.composeAction(
          view,
          'edit',
          encodeDailyText({ ...view.content, text }),
        );
        await transmit();
      },
      forward,
      react: async (view, reaction, id) => {
        await controller.composeAction(
          view,
          'reaction',
          encodeDailyText({ text: reaction, reply: null, forwarded: false }),
          id,
        );
        await transmit();
      },
      // One verified read after the selection's requests have all settled.
      remove: removeMessages,
      // Stored locally first; sending never rereads the open history, which
      // emptied the chat while it ran (12/11/2026).
      pin: async (view, until) => {
        await controller.composeAction(
          view,
          'pin',
          encodeDailyText({
            text: pinText(until),
            reply: null,
            forwarded: false,
          }),
        );
        void sendActions().catch(reportTextSaveError);
      },
    },
  });
  function invalidateGroupAuthority(event: LiveEvent): void {
    if (['invalidated', 'revoked', 'ended'].includes(event))
      groups.suspend(event === 'revoked' || event === 'ended');
  }
  /** The account receiver reads ordinary messages only. */
  function protectedNews(): void {
    protectedHistory?.hint();
    protectedPreviews?.follow(listedPeers);
  }
  /** Rows read ahead are older than this event. What changed between that read
   * and the live connection was not announced, so opening it asks once. */
  function protectedRowsOutdated(event: LiveEvent): void {
    protectedPreviews?.outdated();
    if (event === 'ready') protectedPreviews?.follow(listedPeers);
  }
  function hideLiveHistory(event: LiveEvent): void {
    // Delivery/presence hints may come from the page being prepared. Let that
    // bounded page confirm and commit its cursor before the queued probe runs.
    if (event === 'changed') {
      controller.hint();
      protectedNews();
      return;
    }
    stopPreload();
    if (event === 'revoked' || event === 'ended') {
      mediaSubmissions.reset();
      sendFollowup.reset();
      composer.cancelRecording();
      composer.clearAttachment();
      playback.close();
    }
    if (['authorization', 'invalidated', 'revoked', 'ended'].includes(event))
      suspend('invalidate');
    else if (event === 'removed' && expectingOwnRemoval()) {
      mediaCatalogue.clear();
      // The notice carries no message: it may be this tab's own deletion
      // coming back. The probe requested next verifies it, with any other
      // removal, before publishing; the open chat stays shown meanwhile.
      // The list refreshes its previews in place: clearing them first
      // reordered every contact until they returned (owner, 13/11/2026).
      refreshDirectoryPreviews();
      controller.hint();
    } else if (event === 'removed') {
      mediaCatalogue.clear();
      previews.clear();
      renderContacts();
      // Cancel the history token immediately without cancelling an in-flight
      // signed mutation (the sender receives its own deletion before its reply).
      protectedHistory?.invalidated();
      historyUi.clearMedia();
      controller.removed();
      groups.removed();
      menu.close();
      searchPanel.close();
    } else suspend();
  }
  function expectingOwnRemoval(): boolean {
    return (
      controller.expectingOwnRemoval ||
      groups.expectingOwnRemoval ||
      !!protectedHistory?.expectingOwnRemoval
    );
  }
  async function removeMessages(views: readonly MessageView[]) {
    assertRemovalBatch(views);
    const classical = views.filter((view) => view.transport !== 'openmls');
    const protectedViews = views.filter((view) => view.transport === 'openmls');
    const protectedResults =
      protectedHistory && options.protectedText && protectedViews.length
        ? await removeProtectedMessages({
            access,
            history: protectedHistory,
            pilot: options.protectedText,
            views: protectedViews,
          })
        : [];
    if (!classical.length) return protectedResults;
    return [
      ...protectedResults,
      ...(await verifyMessageRemovals(await controller.removeMany(classical), {
        refresh: synchronizeVisible,
        done: (id) => controller.ownRemovalDone(id),
      })),
    ];
  }
  async function checkVoiceAuthority(): Promise<void> {
    await playback.check((peer) => controller.playbackAllowed(peer));
    await composer.checkRecordingAuthority((peer) =>
      controller.playbackAllowed(peer),
    );
  }
  function node<T extends HTMLElement>(selector: string): T | null {
    return (
      mounted?.querySelector<T>(selector) ??
      directory?.querySelector<T>(selector) ??
      null
    );
  }
  function connected(): boolean {
    return !!directory?.isConnected;
  }
  function renderStatusMessage(): void {
    const immediate = node('[data-message-live]');
    if (immediate) immediate.textContent = live.notice;
    const retry = node('[data-message-refresh]');
    if (retry)
      retry.textContent = synchronization.failed
        ? t('Try again')
        : t('Sync now');
    renderChatStatus();
    const directoryStatus = node('[data-directory-status]');
    if (directoryStatus)
      directoryStatus.textContent = synchronization.failed ? message : '';
  }
  /** While an attachment is sent, the strip shows its ring instead of text. */
  function renderUploadStatus(text: HTMLElement): boolean {
    if (mediaSubmissions.active) return false;
    if (!synchronization.busy) uploading = null;
    if (uploading === null) return false;
    uploadIndicator.set(uploading);
    text.replaceChildren(uploadIndicator.element);
    const strip = text.closest<HTMLElement>('.chat-feedback');
    if (strip) strip.dataset['state'] = 'notice';
    return true;
  }
  function renderChatStatus(): void {
    const text = node('[data-message-status]');
    if (!text) return;
    if (renderUploadStatus(text) || recoveryNotice.show(text)) return;
    const upToDate =
      !synchronization.failed && message === t('Conversations updated.');
    // Initial loading belongs to the selected history gate. Ordinary sends,
    // edits, removals and account maintenance must not announce another sync.
    text.textContent = upToDate ? '' : message;
    const strip = text.closest<HTMLElement>('.chat-feedback');
    if (strip) strip.dataset['state'] = upToDate ? 'ok' : 'notice';
  }
  function listedPeers(): string[] {
    return directoryData.peers
      .filter((peer) => !peer.localOnly)
      .map((peer) => peer.accountId);
  }
  function refreshDirectoryPreviews(): void {
    void previews.refresh(listedPeers());
  }
  function announceSynchronized(): void {
    // An update elsewhere does not explain away a message that did not leave.
    if (outgoing.refusal) {
      message = outgoing.refusal;
      return;
    }
    message = controller.synchronizationIssues.length
      ? t(
          'Some conversations need key recovery or renewed consent. Other conversations continue syncing.',
        )
      : controller.transportPending
        ? t('Some sends are still pending. They will resume automatically.')
        : t('Conversations updated.');
  }
  function status(trigger?: QueueWakeup): void {
    tracePrivateScheduler(
      [
        ...synchronization.sendBlockers(),
        ...(mediaSubmissions.ready ? ['media-submission' as const] : []),
      ],
      synchronization.activeMaintenance,
    );
    mediaSubmissions.resume();
    sendFollowup.resume();
    textQueue.resume(trigger);
    startupWarmup.resume();
    groupDirectoryMaintenance.resume();
    visits.resume();
    renderStatusMessage();
    menu.setBusy(synchronization.busy);
    renderSoundSettings();
    applyMessageAvailability([mounted, directory], synchronization.busy);
    composer.update();
    groups.status(trigger);
    if (trigger === 'foreground-released') historyUi.checkOlder();
  }
  /** A failed save is reported on the Sounds row until the next change. */
  let soundProblem = '';
  async function toggleSound(): Promise<void> {
    soundProblem = '';
    try {
      await sound.setEnabled(!sound.enabled);
    } catch (error: unknown) {
      soundProblem =
        error instanceof Error
          ? translatedError(error.message)
          : t('Could not change sounds.');
      renderSoundSettings();
      return;
    }
    try {
      await savePushSoundPreference(sound.enabled);
    } catch {
      soundProblem = t(
        'Sound changed in the interface, but the push preference was not saved. System notification silence cannot be guaranteed.',
      );
    }
    renderSoundSettings();
  }
  function renderSoundSettings(): void {
    const toggle = settingsHost?.querySelector<HTMLInputElement>(
      '[data-sound-toggle]',
    );
    if (toggle) toggle.checked = sound.enabled;
    const notice = settingsHost?.querySelector('[data-sound-status]');
    if (notice) notice.textContent = soundProblem || sound.notice;
  }
  sound.observe(renderSoundSettings);
  sound.prepare();
  const soundEvents = new AbortController();
  document.addEventListener('pointerdown', () => sound.unlock(), {
    capture: true,
    signal: soundEvents.signal,
  });
  document.addEventListener('keydown', () => sound.unlock(), {
    capture: true,
    signal: soundEvents.signal,
  });
  window.addEventListener(
    'storage',
    (event) => {
      if (event.key === soundPreferenceKey || event.key === null)
        sound.reload();
    },
    { signal: soundEvents.signal },
  );
  async function runGroupSend(
    work: () => Promise<void>,
    diagnostic?: PrivateSendContext,
  ): Promise<boolean | 'deferred'> {
    return synchronization.admitSend(work, diagnostic);
  }
  function action(label: string, work: () => Promise<void>): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.addEventListener('click', () => {
      void run(work);
    });
    return button;
  }
  async function run(
    work: () => Promise<void>,
    diagnostic?: PrivateSendContext,
  ): Promise<void> {
    if (
      !(await synchronization.run(work, diagnostic)) &&
      !synchronization.failed
    )
      reportTextSaveError(
        new Error('Wait for conversations to update, then try again.'),
      );
  }
  /** One page further back in the selected conversation, keeping what is
   * shown meanwhile; true when the window grew. */
  async function loadOlder(): Promise<boolean> {
    const peer = selected,
      shown = rootsShown();
    if (!peer) return false;
    const trace = startHistoryLoad('history', 'older', peer.accountId);
    const admitted = historyWait(trace, 'queue');
    const ran = await synchronization.run(async () => {
      admitted();
      if (selected !== peer) {
        trace?.point('cancelled', { loadOutcome: 'cancelled' });
        return;
      }
      controller.requestOlder();
      if (peer.localOnly) await controller.openArchive(peer.accountId, trace);
      else if (networkAvailable())
        await synchronization.history(() =>
          controller.synchronize({ priority: 'interactive' }, trace),
        );
      else await controller.openOffline(peer.accountId, trace);
      await controller.savePins();
    });
    if (!ran) trace?.point('failed', { loadOutcome: 'failed' });
    return selected === peer && rootsShown() > shown;
  }
  async function loadCentered(direction: HistoryDirection): Promise<void> {
    const peer = selected;
    if (!peer || !synchronization.historyReady || !controller.extend(direction))
      return;
    try {
      await synchronization.run(async () => {
        if (selected !== peer) return;
        if (peer.localOnly) await controller.openArchive(peer.accountId);
        else if (!networkAvailable())
          await controller.openOffline(peer.accountId);
        else
          await synchronization.history(() =>
            controller.synchronize({ priority: 'interactive' }),
          );
      });
    } finally {
      if (selected === peer) controller.cancelExtension();
    }
  }
  /** Opens a private-chat match at its message; other results open their conversation. */
  function openSearchResult(item: SearchItem, entry: ConversationEntry): void {
    if (entry.reveal) {
      entry.reveal(item.id, item.sequence);
      return;
    }
    const peer = directoryData.peers.find((p) => p.accountId === item.peer);
    if (!peer) {
      entry.open();
      return;
    }
    openHistoricalMessage(peer, item.id, item.sequence);
  }
  function openHistoricalMessage(
    peer: ConversationPeer,
    id: string,
    sequence: number | undefined,
  ): void {
    if (sequence === undefined) {
      void revealSearchMatch(id, peer);
      return;
    }
    void requestPeer(peer, sequence)
      .then(() => revealSearchMatch(id, peer))
      .catch((error: unknown) => {
        if (
          selected?.accountId === peer.accountId &&
          !expectedInterruption(error)
        )
          showToast(t('Could not open the selected message.'));
      });
  }
  async function revealSearchMatch(
    id: string,
    peer: ConversationPeer,
  ): Promise<void> {
    const open = () => selected?.accountId === peer.accountId;
    const found = await revealMessage(id, {
      row: (message) =>
        node('[data-message-history]')?.querySelector<HTMLElement>(
          `article[data-message="${CSS.escape(message)}"]`,
        ) ?? null,
      // A failed read counts as no progress, as in scroll-driven loading.
      older: {
        available: () =>
          !controller.searchFocused && controller.olderAvailable(rootsShown()),
        load: () => loadOlder().catch(() => false),
      },
      valid: open,
    });
    if (!found && open())
      showToast(
        t(
          controller.searchFocused
            ? 'Could not open the selected message.'
            : 'This message is further back. Scroll up to load earlier messages.',
        ),
      );
  }
  function rootsShown(): number {
    return (rows ?? []).filter((row) => !row.relation && row.kind !== 'profile')
      .length;
  }
  function stopPreload(): void {
    synchronization.stopPreload();
  }
  function conversationVisible(selector = '.chat-panel'): boolean {
    return (
      document.visibilityState === 'visible' && conversationMounted(selector)
    );
  }
  function conversationMounted(selector: string): boolean {
    return !!mounted?.isConnected && !!node(selector)?.getClientRects().length;
  }
  function enterConversation(): void {
    navigatingToConversation = true;
    try {
      options.openConversation();
    } finally {
      navigatingToConversation = false;
    }
  }
  function requestRefresh(
    update: LiveUpdate = 'refresh',
    work: VaultWorkOptions = {},
  ): void {
    synchronization.request(update, work);
  }
  function renderHistory(
    update: HistoryUpdate = 'history',
    trace?: LoadTrace,
  ): void {
    historyUi.render(rows, update, trace);
    if (!session || !selected || !rows) {
      mediaCatalogue.clear();
      return;
    }
    if (controller.searchFocused) return;
    const peer = selected;
    const account = session;
    const views = dailyViews(rows);
    const conversation = JSON.stringify([peer.accountId, !!peer.localOnly]);
    mediaCatalogue.prepare(
      catalogueIdentity(conversation, views),
      () =>
        privateGallerySource({
          access,
          sync,
          session: account,
          peer: peer.accountId,
          localOnly: !!peer.localOnly,
        }),
      { conversation, rows: views },
    );
  }
  function choose(_mode: 'reply', view: MessageView): void {
    composer.reply(view, rows ?? []);
  }
  function clearSessionPanels(): void {
    forwardedGroups.clear();
    mounted?.querySelectorAll('form').forEach((form) => form.reset());
    node('[data-representative-chat]')?.replaceChildren();
    node('[data-message-pending]')?.replaceChildren();
    composer.setPeer(null);
  }
  async function sendPending(
    work: VaultWorkOptions = {},
    yieldAfterMessage?: () => boolean,
  ): Promise<void> {
    outgoing.beginTransfer();
    try {
      await controller.sendPending(work, yieldAfterMessage);
    } catch (error: unknown) {
      outgoing.failTransfer(refusalReason(error));
      mediaSubmissions.failTransfer();
      renderHistory();
      throw error;
    }
  }
  /** Sends stored message actions when the chat is free, without rereading
   * the open history; a few bounded retries while other work holds it. */
  async function sendActions(): Promise<void> {
    for (let attempt = 1; attempt <= 5; attempt++) {
      if (!networkAvailable()) return;
      if (
        await synchronization.run(() =>
          sendPending({ priority: 'interactive' }),
        )
      )
        return;
      if (synchronization.failed) return;
      await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
    }
  }
  async function transmit(): Promise<void> {
    if (networkAvailable()) {
      await sendPending();
      if (
        !(await synchronizeVisible({ priority: 'interactive' }, () =>
          controller.savePins(),
        ))
      )
        return;
    }
  }
  const forwardedGroups = new Set<string>();
  function forwardContacts() {
    return [
      ...directoryData.peers
        .filter((p) => !p.localOnly)
        .map((peer) => ({
          id: peer.accountId,
          title: peerTitle(peer),
          seed: peer.address,
        })),
      ...groups.entries
        .filter((g) => !g.localOnly)
        .map((group) => ({
          id: 'group:' + group.state.groupId,
          title: group.title,
          seed: group.state.groupId,
        })),
    ];
  }
  async function flushForward(): Promise<void> {
    for (const id of forwardedGroups) {
      await groups.sendGroupDrafts(id);
      forwardedGroups.delete(id);
    }
    await transmit();
  }
  function readMedia(
    view: MessageView,
    thumbnail: boolean,
    diagnostic?: Parameters<Messages['media']>[2],
  ) {
    return view.transport === 'openmls' && protectedMedia
      ? protectedMedia.read(view, thumbnail, diagnostic)
      : controller.media(view, thumbnail, diagnostic);
  }
  async function forward(
    view: DailyView<MessageView>,
    peer: string,
  ): Promise<void> {
    return forwardContent(view, peer, (thumbnail) =>
      readMedia(view, thumbnail),
    );
  }
  async function forwardContent(
    view: DailyView<import('../daily-text/index.ts').DailyRow>,
    peer: string,
    load: (thumbnail: boolean) => Promise<Uint8Array<ArrayBuffer>>,
  ): Promise<void> {
    const group = peer.startsWith('group:') ? peer.slice(6) : null;
    if (
      !group &&
      !directoryData.peers.some((p) => p.accountId === peer && !p.localOnly)
    )
      throw new Error('Select an approved contact to forward to.');
    const destination = group
      ? {
          text: (value: string) => groups.composeFor(group, value, null),
          attachment: (selection: AttachmentSelection, value: string) =>
            groups.composeFor(group, value, selection),
        }
      : {
          text: (value: string) => controller.compose(peer, value),
          attachment: (selection: AttachmentSelection, value: string) =>
            controller.composeAttachment(peer, selection, value),
        };
    await stageForwardedMessage({
      view,
      load,
      destination,
      ...(group ? { encode: encodeGroupText } : {}),
    });
    if (group) forwardedGroups.add(group);
  }

  function sameSession(value: AccountSession | null): boolean {
    return (
      value?.accountId === session?.accountId &&
      value?.deviceId === session?.deviceId &&
      value?.csrf === session?.csrf
    );
  }
  async function renderPending(): Promise<void> {
    const list = node('[data-message-pending]');
    if (!list) return;
    const expected = generation,
      peer = selected?.accountId,
      revision = ++pendingRender;
    const current = () =>
      expected === generation &&
      revision === pendingRender &&
      peer === selected?.accountId &&
      list === node('[data-message-pending]');
    const pending = await controller.pending();
    if (!current()) return;
    list.replaceChildren(
      ...pending
        .filter(
          (item) =>
            item.peer === peer &&
            !item.text &&
            !outgoing.has(item.id) &&
            !mediaSubmissions.has(item.id),
        )
        .map((item) =>
          pendingBubble(
            action(t('Delete send'), async () => {
              await controller.discard(item.id);
            }),
          ),
        ),
    );
    if (!peer || rows === null) return;
    const restored = await outgoing.restorePending({
      peer,
      pending: pending.filter((item) => !mediaSubmissions.has(item.id)),
      verified: rows,
      current: () => current() && rows !== null,
      read: (ids) => controller.pendingTexts(peer, ids),
    });
    if (restored) renderHistory();
  }
  /** Sends and reads refused before the recovery code continue at once. */
  function recoveryChanged(required: boolean): void {
    if (required) {
      status();
      return;
    }
    message = t('Conversations updated.');
    void protectedHistory?.refresh().catch(reportTextSaveError);
    refusedSends.retry();
    requestRefresh();
  }
  function reportTextSaveError(error: unknown): void {
    message =
      error instanceof Error
        ? translatedError(error.message)
        : t('Could not complete the operation.');
    status();
  }
  function contactUnavailable(): boolean {
    return !!selected && contactAvailability.unavailable(selected.accountId);
  }
  function canCompose(): boolean {
    return (
      !!session &&
      !!selected &&
      !selected.localOnly &&
      !contactUnavailable() &&
      rows !== null &&
      !continuity.suspended
    );
  }
  function canQueueText(): boolean {
    return canCompose() && composer.acceptsQueuedText;
  }
  function queueText(event: Event): boolean {
    if (!canQueueText() || !selected) return false;
    const peer = selected.accountId;
    try {
      let id: string | undefined;
      const admitted = composer.queueText((text, reply) => {
        id = crypto.randomUUID();
        beginPrivateSend(id, event);
        textQueue.enqueue({
          id,
          peer,
          text: encodeDailyText({ text, reply, forwarded: false }),
        });
        traceSend('draft-admitted', id);
      });
      if (admitted && id) traceSend('ui-available', id);
      return admitted;
    } catch (error: unknown) {
      reportTextSaveError(error);
      return true;
    }
  }
  function organizationIds(): string[] {
    return [
      ...directoryData.peers.map((p) => p.accountId),
      ...agenda.ids,
      ...groups.entries.map((g) => g.state.groupId),
    ];
  }
  function performDirectoryAction(work: () => Promise<void>): void {
    const expected = generation;
    void run(async () => {
      if (expected !== generation) throw new Error('Session changed.');
      await work();
      if (expected !== generation) throw new Error('Session changed.');
      renderContacts();
    });
  }
  function contactActions(
    contact: AddressBookEntry,
    settingsId: string,
    mutePeer: string | null,
  ): ConversationAction[] {
    const favoriteId = agenda.id(contact),
      perform = performDirectoryAction;
    return [
      ...organizationActions({
        daily,
        settingsId,
        favoriteId,
        mutePeer,
        perform,
      }),
      {
        id: 'block',
        label: t('Block contact'),
        icon: 'block',
        perform: () =>
          perform(async () => {
            const expected = generation;
            if (composer.recording || composer.voicePreview)
              throw new Error(
                'Send or remove the voice preview before blocking the contact.',
              );
            await contacts.snapshot();
            if (expected !== generation) throw new Error('Session changed.');
            await contacts.block(contact, true);
            if (expected !== generation) throw new Error('Session changed.');
            if (
              selected?.ecosystem === contact.ecosystem &&
              selected.address === contact.address
            ) {
              selected = null;
              controller.select(null);
              composer.clearContext();
            }
            await refresh();
          }),
      },
      {
        id: 'remove',
        label: t('Remove contact'),
        icon: 'remove',
        perform: () =>
          perform(async () => {
            const expected = generation;
            await sync.refresh();
            if (expected !== generation) throw new Error('Session changed.');
            await agenda.remove(contact);
          }),
      },
    ];
  }
  function renderContacts(): void {
    directoryUi.renderContacts();
  }
  function reopenSelectedPeer(peer: ConversationPeer): boolean {
    if (
      selected?.accountId !== peer.accountId ||
      rows === null ||
      synchronization.failed
    )
      return false;
    showDirectConversation();
    if (!peer.localOnly) protectedHistory?.open(peer.accountId);
    enterConversation();
    return true;
  }
  function reusePeer(peer: ConversationPeer): boolean {
    if (composer.recording || composer.voicePreview)
      traceChatSync(controller, peer.accountId, {
        event: 'navigation',
        reason: 'voice-preview',
      });
    return !composer.recording && !composer.voicePreview && visits.open(peer);
  }
  function requestPeer(peer: ConversationPeer, focus?: number): Promise<void> {
    const trace = historyUi.opening(peer.accountId);
    const admitted = historyWait(trace, 'queue');
    if (focus === undefined && reopenSelectedPeer(peer))
      return Promise.resolve();
    if (focus === undefined && reusePeer(peer)) return Promise.resolve();
    const current = generation;
    const clear = directoryUi.openingPeer(peer.accountId);
    return synchronization
      .open(
        async () => {
          clear();
          if (current !== generation || continuity.suspended) {
            trace?.point('cancelled', { loadOutcome: 'cancelled' });
            return;
          }
          admitted();
          try {
            await openPeer(peer, focus, trace);
          } catch (error: unknown) {
            trace?.point('failed', { loadOutcome: 'failed' });
            throw error;
          }
        },
        () =>
          current === generation &&
          !continuity.suspended &&
          focus === undefined &&
          reusePeer(peer),
      )
      .finally(() => {
        clear();
        broadcastProfile();
      });
  }
  async function openPeer(
    peer: ConversationPeer,
    focus?: number,
    trace?: LoadTrace,
  ): Promise<void> {
    if (
      (composer.recording || composer.voicePreview) &&
      selected?.accountId !== peer.accountId
    )
      throw new Error(
        'Send or remove the voice preview before changing recipients.',
      );
    selectPeer(peer);
    if (focus !== undefined) controller.focusAround(focus);
    if (!networkAvailable()) {
      await controller.openOffline(peer.accountId, trace);
      return;
    }
    if (peer.localOnly) {
      await controller.openArchive(peer.accountId, trace);
      return;
    }
    if (focus === undefined && visits.restore()) return;
    await synchronizeVisible(
      { priority: 'interactive' },
      async () => {
        await controller.savePins();
        await historyUi.markRead(daily);
      },
      trace,
    );
    // Opening one conversation only needs its read receipts. Account-wide
    // presence, push settings and peer states keep their periodic lifecycle.
  }
  function selectPeer(peer: ConversationPeer): void {
    synchronization.cancelOpening();
    showDirectConversation();
    enterConversation();
    composer.clearContext();
    if (selected?.accountId !== peer.accountId)
      resetHistoryPosition(node('[data-message-history]'));
    selected = peer;
    if (peer.localOnly) protectedHistory?.close();
    else protectedHistory?.open(peer.accountId);
    renderContacts();
    mountRepresentativeChat(peer);
    composer.setPeer(peer.accountId);
    controller.select(peer.accountId);
    renderHistory();
    // Pending bubbles belong to the open conversation only; a failed local
    // read keeps the previous list until the next send or synchronization.
    renderPending().catch(() => undefined);
  }
  function mountRepresentativeChat(peer: ConversationPeer): void {
    const representativePanel = node('[data-representative-chat]');
    representativePanel?.replaceChildren();
    if (representativePanel && !peer.localOnly)
      options.representatives?.mountChat(
        representativePanel,
        peer,
        async (text) => {
          if (selected?.accountId !== peer.accountId)
            throw new Error('Conversation changed.');
          await controller.compose(peer.accountId, text);
          await transmit();
        },
      );
  }
  function showDirectConversation(): void {
    groups.deselect();
    const direct = node('[data-direct-conversation]');
    if (direct) direct.hidden = false;
  }
  function renderPresence(): void {
    const presence = node('[data-peer-presence]'),
      state = selected ? states.get(selected.accountId) : null;
    if (!presence) return;
    const text = presenceText(state);
    presence.classList.toggle('peer-address', text === null);
    // Without shared presence the subtitle identifies a named wallet instead of stating an absence.
    presence.textContent =
      text ?? (selected?.name ? shortAddress(selected.address) : '');
  }
  function presenceText(state: PeerState | null | undefined): string | null {
    if (state?.online) return t('Online');
    return null;
  }
  function contactsMore(): void {
    const button = node('[data-message-more-contacts]');
    if (button)
      button.hidden =
        !directoryData.hasMore(networkAvailable()) && groups.next === null;
  }
  async function refreshContacts(
    more = false,
    work: VaultWorkOptions = {},
  ): Promise<void> {
    await directoryData.refresh(more, true, work);
    contactsMore();
  }
  async function refreshLocalContacts(more = false): Promise<void> {
    await directoryData.refresh(more, false);
    if (session) await groups.refresh(more);
    else await daily.loadSettings(organizationIds());
    renderContacts();
    contactsMore();
    if (selected && conversationVisible('[data-direct-conversation]'))
      await controller.openOffline(selected.accountId);
  }
  async function refresh(requested: VaultWorkOptions = {}): Promise<void> {
    synchronization.startRefresh();
    const current = generation;
    const initialWork = startupWarmup.initialWork(
      document.visibilityState === 'visible',
    );
    const work: VaultWorkOptions = { ...initialWork, ...requested };
    try {
      await loadMessageDirectory({
        loadVault: () => controller.synchronizeIdentities(work),
        loadContacts: async () => {
          await refreshContacts(false, work);
          const peers = listedPeers();
          protectedPreviews?.prepare(peers);
          protectedInstant?.prepare(peers);
        },
        loadPins: () => controller.loadSynchronizedPins(work),
        guard: () => {
          if (current !== generation) throw new Error('Session changed.');
        },
      });
      await finishDirectoryStartup(current, requested, work);
    } catch (error: unknown) {
      if (current === generation) {
        controller.hideFailedRead(error);
        options.directorySettled?.(session);
      }
      throw error;
    }
  }
  async function finishDirectoryStartup(
    current: number,
    requested: VaultWorkOptions,
    work: VaultWorkOptions,
  ): Promise<void> {
    if (!synchronization.openingRequested) await refreshSelected(requested);
    await controller.savePins(work);
    if (current !== generation) return;
    usefulStartup.request();
    startupWarmup.request();
    if (
      session &&
      networkAvailable() &&
      (document.visibilityState === 'visible' || playback.open)
    )
      live.start();
  }
  async function refreshChangedSelected(
    work: VaultWorkOptions = {},
    scope: ChangeFollowupScope = 'all',
  ): Promise<void> {
    if (groups.selected) return groups.changed(scope);
    const peer = selected;
    if (!peer || !conversationMounted('[data-direct-conversation]')) return;
    if (peer.localOnly) return refreshSelected();
    const changed = await controller.probe(work);
    if (selected !== peer || !conversationMounted('[data-direct-conversation]'))
      return;
    await applyProbe(changed, work);
  }
  /** Ordinary appends reach the open window through the account receiver.
   * Removals, authority changes and a window the receiver passed need the
   * selected history read; it is never the routine path for new messages. */
  async function applyProbe(
    changed: boolean,
    work: VaultWorkOptions,
  ): Promise<void> {
    if (changed && controller.handOffAdvance())
      synchronization.receive('direct');
    else if (changed) {
      synchronization.prepareHistory('direct');
      await synchronization.history(
        () => controller.synchronize(work),
        () => controller.savePins(work),
      );
      return;
    }
    await controller.savePins(work);
  }
  async function refreshSelected(work: VaultWorkOptions = {}): Promise<void> {
    if (!selected || !conversationMounted('[data-direct-conversation]')) return;
    if (selected.localOnly) {
      await controller.openArchive(selected.accountId);
      return;
    }
    await synchronizeVisible(work);
  }
  async function synchronizeVisible(
    work: VaultWorkOptions = { priority: 'interactive' },
    settled?: () => Promise<void>,
    trace?: LoadTrace,
  ): Promise<boolean> {
    if (!conversationMounted('[data-direct-conversation]')) return true;
    if (await controller.probe(work, trace)) {
      await controller.loadPins(work);
      return synchronization.history(
        () => controller.synchronize(work, trace),
        settled,
      );
    }
    await settled?.();
    return true;
  }
  async function submit(): Promise<void> {
    if (selected?.localOnly)
      throw new Error(
        'Ask your contact for permission to send new messages. Your saved history remains available.',
      );
    if (!(await composer.save(selected?.accountId ?? null))) return;
    await renderPending();
    if (networkAvailable()) await sendPending();
    sendFollowup.queue();
  }
  /** The message carries only the KLIPY link, inside the usual E2EE text. */
  async function sendGif(url: string): Promise<void> {
    await composer.saveGif(
      selected?.accountId ?? null,
      !!selected?.localOnly,
      url,
    );
    await renderPending();
    if (networkAvailable()) {
      await sendPending();
      await synchronizeVisible();
    }
  }
  async function sendSticker(file: PublicStickerFile): Promise<void> {
    await composer.saveSticker(
      selected?.accountId ?? null,
      !!selected?.localOnly,
      file,
    );
    await renderPending();
    if (networkAvailable()) {
      await sendPending();
      await synchronizeVisible();
    }
  }
  async function dailyTick(): Promise<void> {
    if (!session || !networkAvailable()) return;
    const current = generation;
    await activity.refresh();
    if (current !== generation || !connected()) return;
    await pushSettings?.refresh();
    await daily.configure(preferences());
    await daily.heartbeat(document.visibilityState === 'visible');
    if (current !== generation || !connected()) return;
  }
  async function searchPage(
    query: string,
    after: string | null,
  ): Promise<SearchPage> {
    if (synchronization.busy)
      throw new Error('Wait for conversations to update, then try again.');
    let result: SearchPage | null = null;
    const search = async () => {
      const page = await controller.search(query, after);
      result = {
        ...page,
        next: page.next ?? (groups.entries.length ? 'groups:' : null),
      };
    };
    await awaitMessageWork(
      async () => {
        if (after?.startsWith('groups:')) {
          const page = await groups.search(
            query,
            after.slice('groups:'.length) || null,
          );
          result = {
            ...page,
            next: page.next === null ? null : 'groups:' + page.next,
          };
          return;
        }
        return search();
      },
      (work) =>
        synchronization.run(async () => {
          await synchronization.history(work);
        }),
    );
    if (!result) throw new Error(message);
    return result;
  }
  function releaseConversation(reason: 'pause' | 'directory'): void {
    protectedHistory?.close();
    directoryUi.pause();
    externalAbort.abort();
    historyUi.clearMedia();
    externalAbort = new AbortController();
    suspend(reason);
    groups.leave();
    composer.pause();
    synchronization.resume();
  }
  /** Rows still being read ahead stay hidden too. */
  function hidePreviews(): void {
    protectedPreviews?.outdated();
    previews.clear();
  }
  function suspend(
    reason: 'pause' | 'invalidate' | 'directory' = 'pause',
  ): void {
    visits.reset();
    synchronization.cancelOpening();
    if (reason !== 'directory') hidePreviews();
    if (reason === 'invalidate') protectedPreviews?.clear();
    protectedInstant?.clear();
    renderContacts();
    stopPreload();
    menu.close();
    contactInfo.close();
    gallery.close();
    composer.closePicker();
    if (reason === 'invalidate') {
      protectedHistory?.suspend();
      controller.close();
    } else
      controller.pause(reason === 'directory' ? 'conversation' : 'account');
    groups.suspend();
    rows = null;
    // Returning to the list keeps the last search; account changes clear it.
    if (reason === 'directory') searchPanel.hide();
    else searchPanel.close();
    renderHistory();
  }
  function attachmentProgress(progress: {
    message?: string;
    done: number;
    total: number;
  }): void {
    if (progress.message && mediaSubmissions.has(progress.message)) {
      mediaSubmissions.progress({ ...progress, message: progress.message });
      return;
    }
    if (!synchronization.busy || !mounted?.isConnected) return;
    uploading = progress.total ? progress.done / progress.total : 0;
    message = t(
      'Uploading attachment: part {0} of {1}. Closing the app pauses the transfer; the encrypted draft is preserved.',
      [progress.done, progress.total],
    );
    status();
  }
  /** Typed text is not stored anywhere, so leaving the page asks first. */
  function unsentWork(): boolean {
    return (
      composer.recording ||
      composer.voicePreview ||
      textQueue.unsaved ||
      mediaSubmissions.unsaved ||
      composer.text.trim() !== ''
    );
  }
  function beforeUnload(event: BeforeUnloadEvent): void {
    if (!unsentWork()) return;
    event.preventDefault();
    event.returnValue = '';
  }
  function offline(): void {
    live.stop();
    suspend();
    message = t('Offline. Saved history remains available on this device.');
    void run(refreshLocalContacts);
    status('connectivity');
  }
  function online(): void {
    if (session && (document.visibilityState === 'visible' || playback.open))
      live.start();
    suspend();
    requestRefresh();
    status('connectivity');
  }
  function visibilityChanged(): void {
    const visible = document.visibilityState === 'visible',
      current = generation;
    if (!visible && composer.recording)
      void composer.stopRecording(
        t(
          'The browser interrupted recording. Check the preserved excerpt when you return.',
        ),
      );
    continuity.visibility(visible);
    status('session-view');
    synchronization.resume({ priority: 'interactive' });
    void daily.heartbeat(visible).catch(() => {
      if (current !== generation) return;
      message = t(
        'Could not update presence. Online status will stop after the activity timeout.',
      );
      status();
    });
    if (!visible || !session || !networkAvailable()) return;
    broadcastProfile();
    historyUi.resume();
    if (groups.selected) requestRefresh('probe');
    void historyUi.markRead(daily).catch((error: unknown) => {
      if (current !== generation) return;
      suspend('invalidate');
      message =
        error instanceof Error
          ? error.message
          : t('Could not verify read receipts.');
      status();
    });
  }
  function controlsChanged(): void {
    suspend('invalidate');
    requestRefresh();
  }
  function devicesChanged(): void {
    suspend('invalidate');
    void checkVoiceAuthority();
  }
  function historyImported(): void {
    controller.hide();
    synchronization.prepareHistory();
    groups.historyChanged();
    if (mounted?.isConnected && !synchronization.busy)
      void run(networkAvailable() ? refresh : refreshLocalContacts);
  }
  async function groupTick(): Promise<void> {
    if (!mounted?.isConnected) return;
    if (!live.current) {
      await groups.refreshDirectory();
      groupDirectoryMaintenance.queue();
      if (synchronization.shouldYieldMaintenance) return;
    }
    if (conversationVisible('[data-group-conversation]'))
      await groups.resumePending();
  }
  async function periodicMessages(): Promise<void> {
    await groupTick();
    if (synchronization.shouldYieldMaintenance) return;
    if (
      !conversationMounted('[data-direct-conversation]') ||
      !selected ||
      selected.localOnly
    )
      return;
    await synchronization.resumePending();
    if (!live.current && (await controller.probe())) {
      if (!conversationMounted('[data-direct-conversation]')) return;
      synchronization.prepareHistory();
      if (!(await synchronization.history(() => controller.synchronize())))
        return;
      await controller.savePins();
    }
  }
  async function periodicMessageWork(): Promise<boolean> {
    if (!live.current) return true;
    if (
      conversationVisible('[data-group-conversation]') &&
      (await groups.pendingWork())
    )
      return true;
    return synchronization.pendingWork();
  }
  function preferencesChanged(): void {
    if (!startupWarmup.ready || startupWarmup.pending) return;
    if (!synchronization.busy && session && networkAvailable())
      void synchronization.maintainPresence();
    broadcastProfile();
  }
  /** Background round; a failure is retried by the next tick or profile save. */
  function broadcastProfile(): void {
    const peer =
      selected && !selected.localOnly ? selected.accountId : undefined;
    profileBroadcast.run(peer).catch(() => undefined);
  }
  function pageHide(event: PageTransitionEvent): void {
    continuity.freeze();
    usefulStartup.reset();
    synchronization.reset();
    startupWarmup.pause();
    groupDirectoryMaintenance.pause();
    if (composer.recording)
      void composer.stopRecording(
        t(
          'The browser interrupted recording. Check the preserved excerpt when you return.',
        ),
      );
    if (!event.persisted) {
      resetPrivateSendDiagnostics();
      textQueue.reset();
      mediaSubmissions.reset();
      sendFollowup.reset();
      outgoing.reset();
      startupWarmup.reset();
      groupDirectoryMaintenance.reset();
      composer.dispose();
      groups.suspend(true);
      playback.close();
      synchronization.close();
      soundEvents.abort();
      void sound.dispose().catch(() => {
        message = t('Could not stop audio in this browser.');
        status();
      });
    }
    suspend(event.persisted ? 'pause' : 'invalidate');
  }
  function pageShow(event: PageTransitionEvent): void {
    if (event.persisted) continuity.resume();
  }
  bindMessageLifecycle({
    offline,
    online,
    visibility: visibilityChanged,
    freeze: () => continuity.freeze(),
    resume: () => continuity.resume(),
    controls: controlsChanged,
    devices: devicesChanged,
    imported: historyImported,
    preferences: preferencesChanged,
    tick: () => {
      continuity.changed();
      broadcastProfile();
      return synchronization.periodicTick();
    },
    progress: attachmentProgress,
    beforeUnload,
    pageHide,
    pageShow,
  });
  function bind(selector: string, handler: () => void): void {
    node(selector)?.addEventListener('click', handler);
  }
  async function moreConversations(): Promise<void> {
    await refreshContacts(true);
    if (groups.next !== null) await groups.refresh(true);
    else await daily.loadSettings(organizationIds());
    renderContacts();
    contactsMore();
  }
  function bindMessageControls(): void {
    bind('[data-message-refresh]', () => {
      if (synchronization.resumeHistory()) return;
      if (mediaSubmissions.retry()) return;
      if (live.connected) {
        void run(() => refresh({ priority: 'interactive' }));
        return;
      }
      if (session && networkAvailable()) live.retry();
      requestRefresh();
    });
    bind('[data-message-more-contacts]', () => {
      void run(() =>
        networkAvailable() ? moreConversations() : refreshLocalContacts(true),
      );
    });
    node<HTMLFormElement>('[data-message-form]')?.addEventListener(
      'submit',
      (event) => {
        event.preventDefault();
        if (queueText(event)) return;
        try {
          if (!canCompose()) {
            if (selected?.localOnly)
              throw new Error(
                'Ask your contact for permission to send new messages. Your saved history remains available.',
              );
            throw new Error(
              'Wait for conversations to update, then try again.',
            );
          }
          if (
            selected &&
            composer.takeSubmission(selected.accountId, (input) =>
              mediaSubmissions.enqueue(input, event),
            )
          )
            return;
          if (synchronization.busy) {
            reportTextSaveError(
              new Error('Wait for conversations to update, then try again.'),
            );
            return;
          }
          void run(submit);
        } catch (error: unknown) {
          reportTextSaveError(error);
        }
      },
    );
  }
  function mountGroups(container: HTMLElement): void {
    const panel = container.querySelector<HTMLElement>(
        '[data-group-conversation]',
      ),
      sidebar = node('[data-group-sidebar]');
    if (panel && sidebar) groups.mount(panel, sidebar);
    const direct = node('[data-direct-conversation]');
    if (direct) direct.hidden = !!groups.selected;
  }
  return {
    createGroup: () => groups.create(),
    joinGroup: (url = '') => groups.join(url),
    groupInvites: () => groups.invites(),
    respondGroupInvite: (id: string, accept: boolean) =>
      groups.respondInvite(id, accept),
    /** Private contact photos for other views, from cards already verified on this device. */
    peerPhoto: (host: HTMLElement, peer: string, signal: AbortSignal) =>
      showPeerPhoto(host, peer, signal),
    statusesChanged(authors: ReadonlySet<string>): void {
      statusAuthors = authors;
      renderContacts();
    },
    async openContact(peer: Peer): Promise<void> {
      await requestPeer(peer);
    },
    async contactSaved(contact: AddressBookEntry): Promise<void> {
      await agenda.saved(contact);
      renderContacts();
    },
    prepareCall(): void {
      if (composer.recording)
        throw new Error(
          'Stop or cancel voice recording before starting or answering a call. The preview remains available.',
        );
    },
    callLabel: (peer: string) =>
      directoryData.peers.find((p) => p.accountId === peer)?.name ||
      directoryData.peers.find((p) => p.accountId === peer)?.address ||
      t('Approved contact {0}', [peer.slice(0, 8)]),
    openSearch: (scope: 'private' | 'public' = 'private') =>
      searchPanel.open(scope),
    applyPrivacy: (preferences: DailyPreferences) =>
      daily.configure(preferences),
    setSession(value: AccountSession | null): void {
      if (sameSession(value)) {
        session = value;
        controller.setSession(value);
        daily.setSession(value);
        groups.setSession(value);
        return;
      }
      generation++;
      stars.clear();
      protectedHistory?.close();
      options.protectedText?.clear();
      ordinaryRows = null;
      starredList.close();
      gallery.close();
      mediaCatalogue.clear();
      contactInfo.close();
      visits.reset();
      textQueue.reset();
      mediaSubmissions.reset();
      sendFollowup.reset();
      outgoing.reset();
      continuity.reset();
      previews.clear();
      protectedPreviews?.clear();
      protectedInstant?.clear();
      historyUi.clear();
      externalAbort.abort();
      externalAbort = new AbortController();
      directoryData.clear();
      menu.reset();
      directoryUi.reset();
      searchPanel.close();
      composer.cancelRecording();
      playback.close();
      live.stop();
      composer.resetPicker();
      usefulStartup.reset();
      synchronization.reset();
      startupWarmup.reset();
      groupDirectoryMaintenance.reset();
      session = value;
      contacts.setSession(value);
      daily.setSession(value);
      pushSettings?.reset();
      controller.setSession(value);
      groups.setSession(value);
      resetPrivateSendDiagnostics();
      selected = null;
      states.clear();
      composer.clearContext();
      composer.clearAttachment();
      clearSessionPanels();

      message = value
        ? t('Open and sync contacts to start chatting.')
        : t('Sign in and authorize this device to chat.');
      renderContacts();
      renderHistory();
      status('session-view');
    },
    ready(): void {
      if (selected) mountRepresentativeChat(selected);
      if (
        session &&
        networkAvailable() &&
        document.visibilityState === 'visible'
      )
        live.start();
      if (!navigatingToConversation && session && networkAvailable())
        requestRefresh();
    },
    /** App-tab return: the directory is still live and loaded. Only the
     * selected history needs its normal authorization/snapshot check. */
    resume(): void {
      if (!session || !networkAvailable()) return;
      live.start();
      if (!navigatingToConversation)
        void synchronization.open(() =>
          groups.selected ? groups.refresh() : refreshSelected(),
        );
      synchronization.resume();
    },
    canActivate: () =>
      !synchronization.busy && !unsentWork() && groups.canActivate(),
    // In-app navigation closes/rechecks history, while keeping the directory
    // previews that are already retained when the conversation is hidden.
    leave: () => releaseConversation('directory'),
    viewChanged(): void {
      if (!conversationVisible()) releaseConversation('directory');
      else this.ready();
    },
    /** Notifications and calls: push owns its group, sound is one row. */
    mountSettings(hosts: { push: HTMLElement; sound: HTMLElement }): void {
      settingsHost = hosts.sound;
      hosts.sound.innerHTML = soundSettings();
      pushSettings = mountPushSettings(hosts.push, daily);
      hosts.sound
        .querySelector('[data-sound-toggle]')
        ?.addEventListener('change', () => {
          void toggleSound();
        });
      status();
    },
    mount(container: HTMLElement, directoryHost: HTMLElement): void {
      directoryUi.pause();
      mounted = container;
      directory = directoryHost;
      container.innerHTML = directChat();
      composer.mount(container);
      bindInfoTrigger(
        container.querySelector<HTMLElement>('[data-chat-info]'),
        showContactInfo,
      );
      bindChatOptions(container);
      mountGroups(container);
      directoryUi.bind();
      bindMessageControls();
      renderContacts();
      renderHistory();
      status();
      if (session && networkAvailable()) {
        live.start();
        requestRefresh();
      } else if (!networkAvailable()) void run(refreshLocalContacts);
    },
  };
}

export type { MessageItem } from './history.ts';
export { Messages } from './controller.ts';
export type { MessageView } from './controller.ts';

/** Legacy media/control sends keep their existing discardable progress row. */
function pendingBubble(discard: HTMLButtonElement): HTMLLIElement {
  const li = document.createElement('li'),
    dots = document.createElement('span'),
    label = document.createElement('span');
  li.className = 'chat-pending-bubble';
  dots.className = 'chat-pending-dots';
  dots.setAttribute('aria-hidden', 'true');
  dots.append(...[0, 1, 2].map(() => document.createElement('i')));
  label.className = 'chat-pending-label';
  label.textContent = t('message.sending');
  discard.className = 'chat-pending-discard';
  discard.setAttribute('aria-label', discard.textContent ?? '');
  discard.title = discard.textContent ?? '';
  discard.textContent = '×';
  li.append(dots, label, discard);
  return li;
}

export { protectedMessageView } from './protected-history.ts';
