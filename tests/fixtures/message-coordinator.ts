import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';
import type { TestContext } from 'node:test';
import type { startMessages } from '../../src/client/messages/index.ts';
import type { AccountSession } from '../../src/shared/account/index.ts';
import type { MessageView } from '../../src/client/messages/controller.ts';
import type { ConversationProjection } from '../../src/client/messages/controller.ts';
import type { HistoryUpdate } from '../../src/client/message-visibility/index.ts';
import type { LiveEvent } from '../../src/client/message-live/index.ts';
import type { VaultWorkOptions } from '../../src/client/vault-authority/index.ts';
import type { VaultAccess } from '../../src/client/vault-authority/index.ts';
import type { VaultSync } from '../../src/client/vault-sync/index.ts';
import { deferred } from './deferred.ts';
import type { AttachmentSelection } from '../../src/client/attachments/index.ts';
import type {
  SubmissionItem,
  SubmittedMedia,
} from '../../src/client/messages/attachment-submissions.ts';
import { updateChatComposer } from '../../src/client/chat-ui/index.ts';
import {
  encodeDailyText,
  decodeDailyText,
} from '../../src/shared/daily/index.ts';

// Real screen coordinator, scheduling, startup and wakeups. IO, media and DOM
// projection are adapters; crypto and durable reuse have controller regressions.
const entry = 'src/client/messages/index.ts';
const source = (
  await Promise.all(
    [entry, 'src/client/messages/composer.ts'].map((path) =>
      readFile(path, 'utf8'),
    ),
  )
).join('\n');
const exports = new Map<string, string[]>();
for (const match of source.matchAll(
  /(?:import|export) \{([\s\S]*?)\} from '([^']+)';/gu,
)) {
  exports.set(
    match[2]!,
    match[1]!
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean)
      .concat(exports.get(match[2]!) ?? [])
      .filter((name, index, values) => values.indexOf(name) === index),
  );
}
const real = new Set([
  '../connectivity/index.ts',
  './composer.ts',
  './attachment-submissions.ts',
  './interaction-availability.ts',
  './contact-availability.ts',
  './recovery-notice.ts',
  './refused-sends.ts',
  './synchronization.ts',
  './live-updates.ts',
  './preview-admission.ts',
  './startup.ts',
  './useful-startup.ts',
  './continuity.ts',
  './warmup.ts',
  '../text-send/index.ts',
  './outgoing-text.ts',
  './profile-broadcast.ts',
  './activity.ts',
  './visits.ts',
  './verified-previews.ts',
  './receipt-previews.ts',
  '../conversation-preview/index.ts',
]);
const bundle = await build({
  entryPoints: [entry],
  bundle: true,
  write: false,
  platform: 'browser',
  format: 'iife',
  globalName: 'coordinator',
  plugins: [
    {
      name: 'message-screen-adapters',
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, ({ path, importer }) => {
          if (path === '../message-runtime/index.ts')
            return { path, namespace: 'fixture' };
          if (
            (!importer.endsWith('/src/client/messages/index.ts') &&
              !importer.endsWith('/src/client/messages/composer.ts')) ||
            real.has(path)
          )
            return;
          if (exports.has(path)) return { path, namespace: 'fixture' };
        });
        builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path }) => ({
          contents:
            path === '../message-runtime/index.ts'
              ? 'export const prepareMessageRuntime = () => Promise.resolve();'
              : exports
                  .get(path)!
                  .map((name) => `export const ${name} = fixture.${name};`)
                  .join('\n'),
          loader: 'js',
        }));
      },
    },
  ],
});

export function coordinatorFixture(
  t: TestContext,
  hooks: Pick<Parameters<typeof startMessages>[2], 'liveEvent'> = {},
  controller?: Pick<
    import('../../src/client/messages/controller.ts').Messages,
    | 'probe'
    | 'handOffAdvance'
    | 'synchronize'
    | 'select'
    | 'hide'
    | 'hideFailedRead'
    | 'pause'
  >,
) {
  const calls: string[] = [];
  const directoryWork: VaultWorkOptions[] = [];
  const priorities: {
    operation: string;
    priority: 'interactive' | undefined;
  }[] = [];
  const page = deferred<boolean>();
  const initialization = deferred<void>();
  const groupLoad = deferred<void>();
  const contactLoad = deferred<void>();
  const history = deferred<void>();
  const saving = deferred<void>();
  const sending = deferred<void>();
  const profile = deferred<void>();
  const drafts: { id: string; peer: string; text: string }[] = [];
  const stagedMedia: SubmissionItem[] = [];
  let mediaRows: readonly SubmittedMedia[] = [];
  const state = {
    visibilityState: 'visible',
    chatVisible: true,
    holdPage: false,
    holdInitialization: false,
    holdGroups: false,
    holdContacts: false,
    holdHistory: false,
    historyFailure: null as Error | null,
    historyRows: [] as MessageView[],
    holdSave: false,
    holdSend: false,
    selections: [] as AttachmentSelection[],
    viewOnce: false,
    withProfile: false,
    holdProfile: false,
    liveCurrent: true,
    liveConnected: true,
    groupVisible: false,
    groupSelected: false,
    groupPending: false,
    probeChanged: false,
    // Whether a changed probe is an append the account receiver will apply.
    receiverOwnsAdvance: false,
    pageFailure: null as Error | null,
    restorablePeers: new Set<string>(),
    signals: [] as AbortSignal[],
  };
  let emit: (event: LiveEvent) => void = () => {};
  let lose: () => void = () => {};
  let lifecycle: {
    visibility: () => void;
    freeze: () => void;
    resume: () => void;
    preferences: () => void;
    tick: () => Promise<void>;
    pageHide: (event: { persisted: boolean }) => void;
    pageShow: (event: { persisted: boolean }) => void;
  };
  let publish: (rows: MessageView[] | null) => void = () => {};
  let selectedPeer: string | null = null;
  let choose: (mode: 'reply', view: MessageView) => void = () => {};
  let clickPeer: (
    peer: Parameters<ReturnType<typeof startMessages>['openContact']>[0],
  ) => void = () => {};
  let previews: ReadonlyMap<string, { text: string }> = new Map();
  const noop = () => {};
  const asyncNoop = () => Promise.resolve();
  const base = {
    close: noop,
    hide: noop,
    leave: noop,
    reset: noop,
    clear: noop,
    render: noop,
    opening: noop,
    status: noop,
    setSession: noop,
    observe: noop,
    prepare: noop,
    revalidate: noop,
    bind: noop,
    mount: noop,
    resume: noop,
    cancel: noop,
  };
  const fixture: Record<string, unknown> = {};
  for (const names of exports.values())
    for (const name of names) fixture[name] = noop;
  fixture.historyWait = () => noop;
  fixture.t = (text: string) => text;
  fixture.translatedError = (text: string) => text;
  for (const name of [
    'ContactDirectory',
    'ConversationMenu',
    'EmojiPicker',
    'ConversationSearch',
    'ContactInfoDialog',
    'MessageStars',
    'StarredList',
    'MediaGallery',
    'MediaCatalogue',
    'AttachmentUi',
    'VoiceRecording',
    'MessageDirectoryUi',
    'NotificationSound',
    'ExternalTextHistory',
    'GifSearch',
    'Contacts',
    'PeerPhotos',
    'ConversationPreviewLoader',
  ]) {
    fixture[name] = function () {
      return {
        ...base,
        active: false,
        get selected() {
          return name === 'AttachmentUi' ? (state.selections[0] ?? null) : null;
        },
        get selectedBatch() {
          return state.selections;
        },
        takeSelection: () => state.selections.splice(0),
        state: { phase: 'idle' },
        ids: [],
        values: new Map(),
        refresh: asyncNoop,
        more: false,
        renderContacts: noop,
        contactOrganizationId: (_saved: unknown, id: string) => id,
        pause: noop,
        clearMedia: noop,
        clearSelection: noop,
        pausePreview: noop,
        markRead: () => {
          calls.push('read');
          return Promise.resolve();
        },
        setBusy: noop,
        unlock: noop,
        show: noop,
        run: asyncNoop,
        dispose: asyncNoop,
      };
    };
  }
  fixture.MessageHistoryUi = function (options: {
    composerChanged: () => void;
    actions: { choose: typeof choose };
    submittedMedia: () => readonly SubmittedMedia[];
  }) {
    choose = options.actions.choose;
    return {
      ...base,
      render: () => {
        mediaRows = options.submittedMedia();
        options.composerChanged();
      },
      clearMedia: noop,
      checkOlder: noop,
      markRead: () => {
        calls.push('read');
        return Promise.resolve();
      },
    };
  };
  fixture.MessageDirectory = function (options: {
    changed: (peers: unknown[]) => void;
  }) {
    return {
      ...base,
      peers: [],
      hasMore: () => false,
      refresh: (
        _more: boolean | undefined,
        _online: boolean | undefined,
        work: VaultWorkOptions = {},
      ) => {
        directoryWork.push(work);
        calls.push('contacts');
        options.changed([]);
        return state.holdContacts ? contactLoad.promise : Promise.resolve();
      },
    };
  };
  fixture.MessageDirectoryUi = function (options: {
    openPeer: typeof clickPeer;
    previews: typeof previews;
  }) {
    clickPeer = options.openPeer;
    previews = options.previews;
    return {
      ...base,
      renderContacts: noop,
      pause: noop,
      openingPeer: (peer: string) => {
        calls.push('opening:' + peer);
        return noop;
      },
    };
  };
  fixture.updateChatComposer = updateChatComposer;
  fixture.encodeDailyText = encodeDailyText;
  fixture.decodeDailyText = decodeDailyText;
  fixture.viewOnceEnabled = () => state.viewOnce;
  fixture.dailyViews = () => [];
  const syntheticMessages = function (
    _access: unknown,
    _sync: unknown,
    callback: (
      rows: MessageView[] | null,
      update: HistoryUpdate,
      projection: ConversationProjection,
    ) => void,
    events: { published: (value: { id: string; peer: string }) => void },
  ) {
    publish = (rows) =>
      callback(rows, 'history', { peer: selectedPeer, latest: true });
    return {
      ...base,
      synchronizationIssues: [],
      pause: (scope = 'account') => {
        if (scope === 'account') state.restorablePeers.clear();
        calls.push('pause');
        publish(null);
      },
      removed: () => {
        state.restorablePeers.clear();
        calls.push('removed');
        publish(null);
      },
      hideFailedRead: () => {
        state.restorablePeers.clear();
        calls.push('hide');
        publish(null);
      },
      hide: () => {
        state.restorablePeers.clear();
        calls.push('hide');
        publish(null);
      },
      hint: () => calls.push('hint'),
      appended: () => calls.push('appended'),
      setLiveConnected: (connected: boolean) => {
        if (!connected) state.restorablePeers.clear();
      },
      canRestore: (peer: string) => state.restorablePeers.has(peer),
      restoreSelected: () => {
        if (!selectedPeer || !state.restorablePeers.has(selectedPeer))
          return false;
        calls.push('restore:' + selectedPeer);
        publish([]);
        return true;
      },
      pauseSynchronization: () => calls.push('abort-direct'),
      initialize: () => {
        calls.push('initialize');
        return state.holdInitialization
          ? initialization.promise
          : Promise.resolve();
      },
      loadPins: (options: VaultWorkOptions = {}) => {
        priorities.push({ operation: 'pins', priority: options.priority });
        calls.push('pins');
        return Promise.resolve();
      },
      // Startup splits the same identity work around contact loading.
      synchronizeIdentities: (options: VaultWorkOptions = {}) => {
        priorities.push({ operation: 'pins', priority: options.priority });
        calls.push('vault');
        return Promise.resolve();
      },
      loadSynchronizedPins: (options: VaultWorkOptions = {}) => {
        priorities.push({ operation: 'pins', priority: options.priority });
        calls.push('pins');
        return Promise.resolve();
      },
      takeStartupIdentities: () => undefined,
      savePins: asyncNoop,
      shareProfile: (peer: string) => {
        calls.push('profile:' + peer);
        return state.holdProfile ? profile.promise : Promise.resolve();
      },
      probe: (options: VaultWorkOptions = {}) => {
        priorities.push({ operation: 'probe', priority: options.priority });
        calls.push('probe');
        return Promise.resolve(state.probeChanged);
      },
      handOffAdvance: () => {
        if (state.receiverOwnsAdvance) calls.push('hand-off');
        return state.receiverOwnsAdvance;
      },
      synchronize: (options: VaultWorkOptions = {}) => {
        priorities.push({
          operation: 'synchronize',
          priority: options.priority,
        });
        calls.push('synchronize');
        if (state.historyFailure) return Promise.reject(state.historyFailure);
        if (state.holdHistory)
          return history.promise.then(() => publish(state.historyRows));
        return Promise.resolve().then(() => publish(state.historyRows));
      },
      compose: (peer: string) => {
        calls.push('compose:' + peer);
        return Promise.resolve();
      },
      composeAction: (view: MessageView) => {
        calls.push('edit:' + view.peer);
        return Promise.resolve();
      },
      stageSubmission: (item: SubmissionItem) => {
        stagedMedia.push({ ...item });
        calls.push('stage:' + item.peer);
        drafts.push({ id: item.id, peer: item.peer, text: item.text });
        return Promise.resolve([
          {
            id: item.id,
            peer: item.peer,
            createdAt: item.createdAt,
            content: null,
          },
        ]);
      },
      pending: () => Promise.resolve([]),
      queueText: async (draft: { id: string; peer: string; text: string }) => {
        if (state.holdSave) await saving.promise;
        drafts.push(draft);
        calls.push('compose:' + draft.peer);
      },
      sendPending: async (options: VaultWorkOptions = {}) => {
        priorities.push({ operation: 'send', priority: options.priority });
        calls.push('send-pending');
        if (state.holdSend) await sending.promise;
        for (const draft of drafts.splice(0, 16)) events.published(draft);
      },
      synchronizeAll: (signal: AbortSignal) => {
        calls.push('preload');
        state.signals.push(signal);
        if (state.pageFailure) return Promise.reject(state.pageFailure);
        return state.holdPage ? page.promise : Promise.resolve(false);
      },
      select: (peer: string | null) => {
        selectedPeer = peer;
        calls.push('select:' + String(peer));
        publish(null);
      },
      knownProfile: () => Promise.resolve(null),
      directoryPreviews: () =>
        Promise.resolve(
          new Map([
            [
              'preview-peer',
              {
                id: 'latest',
                sequence: 1,
                text: 'Latest received message',
                own: false,
                read: false,
              },
            ],
          ]),
        ),
    };
  };
  fixture.Messages = syntheticMessages;
  fixture.startGroups = () => ({
    ...base,
    entries: [],
    get selected() {
      return state.groupSelected ? { id: 'synthetic-group' } : null;
    },
    next: null,
    removed: () => calls.push('groups-removed'),
    suspend: () => calls.push('suspend-groups'),
    retryRefused: () => {},
    deselect: noop,
    pauseSynchronization: noop,
    refresh: () => {
      calls.push('groups');
      return state.holdGroups ? groupLoad.promise : Promise.resolve();
    },
    refreshDirectory: () => {
      calls.push('group-directory');
      return state.holdGroups ? groupLoad.promise : Promise.resolve();
    },
    finishDirectoryRefresh: async () => {
      calls.push('groups');
      if (state.holdGroups) await groupLoad.promise;
      return true;
    },
    directoryPresented: noop,
    previewPresented: noop,
    prepareDirectoryPreviews: () => Promise.resolve(false),
    // A general wakeup refreshes the directory like `refresh`.
    changed: (change: 'content' | 'receipts' | 'all') => {
      calls.push(change === 'all' ? 'groups' : 'group-' + change);
      return state.holdGroups ? groupLoad.promise : Promise.resolve();
    },
    counters: () => {
      calls.push('group-counters');
      return Promise.resolve();
    },
    pendingWork: () => Promise.resolve(state.groupPending),
    resumePending: () => {
      calls.push('group-retry');
      return Promise.resolve();
    },
    synchronizeAll: () => Promise.resolve(false),
    setStates: noop,
  });
  fixture.Daily = function () {
    return {
      ...base,
      configure: asyncNoop,
      heartbeat: () => {
        calls.push('heartbeat');
        return Promise.resolve();
      },
      states: () => {
        calls.push('states');
        return Promise.resolve(new Map());
      },
      loadSettings: asyncNoop,
    };
  };
  fixture.LiveMessages = function (options: {
    event: typeof emit;
    changed: () => void;
  }) {
    const live = {
      get connected() {
        return state.liveConnected;
      },
      get current() {
        return state.liveCurrent;
      },
      connecting: false,
      start: () => {
        calls.push('live-start');
      },
      stop: () => {
        calls.push('live-stop');
        state.liveCurrent = false;
        state.liveConnected = false;
        options.changed();
      },
      retry: () => {
        live.stop();
        live.start();
      },
    };
    lose = () => {
      state.liveCurrent = false;
      state.liveConnected = false;
      options.changed();
    };
    emit = (event) => {
      if (event === 'ready') {
        state.liveCurrent = true;
        state.liveConnected = true;
        options.changed();
      }
      options.event(event);
    };
    return live;
  };
  fixture.bindMessageLifecycle = (value: typeof lifecycle) => {
    lifecycle = value;
    return noop;
  };
  const input = Object.assign(new EventTarget(), {
    value: 'Synthetic draft',
    disabled: false,
    focus: noop,
  });
  const send = { disabled: true, hidden: false };
  const cancelComposition = new EventTarget();
  const refreshButton = Object.assign(new EventTarget(), { textContent: '' });
  const compositionBar = { hidden: true };
  const compositionLabel = { textContent: '' };
  const statusFrames: string[] = [];
  const feedback = { dataset: {} as Record<string, string> };
  const chatStatus = {
    get textContent(): string {
      return statusFrames.at(-1) ?? '';
    },
    set textContent(value: string) {
      statusFrames.push(value);
    },
    closest: () => feedback,
    replaceChildren: noop,
  };
  const form = Object.assign(new EventTarget(), {
    dataset: {},
    querySelector: (selector: string) =>
      selector === 'textarea'
        ? input
        : selector === '[data-compose-send]'
          ? send
          : null,
    querySelectorAll: () => [],
  });
  const controls = new Map<string, unknown>([
    ['[data-message-refresh]', refreshButton],
    ['[data-message-status]', chatStatus],
    ['[data-compose-cancel]', cancelComposition],
    ['[data-compose-bar]', compositionBar],
    ['[data-compose-context]', compositionLabel],
    ['[data-message-form]', form],
    ['[data-message-text]', input],
  ]);
  const panel = {
    isConnected: true,
    hidden: false,
    dataset: {},
    innerHTML: '',
    getClientRects: () => (state.chatVisible ? [{}] : []),
    addEventListener: noop,
    querySelectorAll: () => [],
    querySelector: (selector: string) => {
      const control = controls.get(selector);
      if (control) return control;
      const shown =
        ['.chat-panel', '[data-direct-conversation]'].includes(selector) ||
        (selector === '[data-group-conversation]' && state.groupVisible);
      return shown ? panel : null;
    },
  };
  if (controller) {
    const synthetic = syntheticMessages;
    fixture.Messages = function (...args: Parameters<typeof synthetic>) {
      const stub = synthetic(...args);
      return {
        ...stub,
        hideFailedRead: controller.hideFailedRead.bind(controller),
        probe: controller.probe.bind(controller),
        handOffAdvance: controller.handOffAdvance.bind(controller),
        synchronize: controller.synchronize.bind(controller),
        select: (peer: string | null) => {
          stub.select(peer);
          controller.select(peer);
        },
        hide: () => {
          stub.hide();
          controller.hide();
        },
        pause: () => {
          stub.pause();
          controller.pause();
        },
      };
    };
  }
  const context = {
    fixture,
    coordinator: undefined as
      { startMessages: typeof startMessages } | undefined,
    document: Object.assign(state, { addEventListener: noop }),
    window: { addEventListener: noop },
    navigator: { onLine: true },
    Date,
    performance,
    AbortController,
    AbortSignal,
    Event,
    Error,
    crypto,
    TextEncoder,
    setTimeout,
    clearTimeout,
    queueMicrotask,
  };
  runInNewContext(bundle.outputFiles[0]!.text, context);
  if (!context.coordinator) throw new Error('Coordenador ausente.');
  const messages = context.coordinator.startMessages(
    {} as VaultAccess,
    {} as VaultSync,
    {
      playback: {
        open: false,
        close: noop,
        check: asyncNoop,
      } as unknown as Parameters<typeof startMessages>[2]['playback'],
      openConversation: () => calls.push('open-panel'),
      openContact: noop,
      addContact: noop,
      directoryChanged: noop,
      sharedProfile: () =>
        state.withProfile
          ? { name: 'Synthetic', revision: 1, photo: null }
          : null,
      preferences: () => null,
      ...hooks,
    },
  );
  messages.mount(
    panel as unknown as HTMLElement,
    panel as unknown as HTMLElement,
  );
  messages.setSession({
    accountId: 'synthetic',
    deviceId: 'device',
    csrf: 'synthetic',
  } as AccountSession);
  t.after(() => lifecycle.pageHide({ persisted: false }));
  return {
    messages,
    previews: () => previews,
    state,
    calls,
    priorities,
    directoryWork,
    page,
    initialization,
    groupLoad,
    contactLoad,
    history,
    saving,
    sending,
    profile,
    drafts,
    stagedMedia,
    mediaRows: () => mediaRows,
    input,
    send,
    compositionBar,
    statusFrames,
    feedback,
    refreshButton,
    choose: (mode: 'reply', view: MessageView) => choose(mode, view),
    retry: () => refreshButton.dispatchEvent(new Event('click')),
    cancelComposition: () =>
      cancelComposition.dispatchEvent(new Event('click')),
    submit: () => form.dispatchEvent(new Event('submit', { cancelable: true })),
    clickPeer: (peer: Parameters<typeof clickPeer>[0]) => clickPeer(peer),
    preferences: () => lifecycle.preferences(),
    pageHide: (persisted: boolean) => lifecycle.pageHide({ persisted }),
    pageShow: () => lifecycle.pageShow({ persisted: true }),
    emit: (event: LiveEvent) => emit(event),
    lose: () => lose(),
    tick: () => lifecycle.tick(),
    freeze: () => lifecycle.freeze(),
    resume: () => lifecycle.resume(),
    visibility: (value: string) => {
      state.visibilityState = value;
      lifecycle.visibility();
    },
  };
}
