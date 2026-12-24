import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { LiveEvent } from '../src/client/message-live/index.ts';
import { MessageLiveUpdates } from '../src/client/messages/live-updates.ts';
import type { HistoryKind } from '../src/client/messages/preparation.ts';
import { MessageSynchronization } from '../src/client/messages/synchronization.ts';
import { TextSendQueue } from '../src/client/text-send/index.ts';
import { AccountError } from '../src/shared/account/index.ts';

/* Delivery redesign regressions. These assemble the real live routing,
 * synchronization scheduler and text queue the way `messages/index.ts` wires
 * them, with domain readers replaced by counters. Cases still marked `todo`
 * state a target contract that a later phase fixes. They measure scheduling
 * only, not SDK, network or two-device latency. */

/** Scheduler budget from hint to account receipt start, inside the 1 s
 * warm submit-to-display target. Server batching is outside this layer. */
const promptReceiptMs = 250;

type Operation =
  | 'selected-read'
  | 'account-receive'
  | 'account-applied'
  | 'counters'
  | 'group-receive'
  | 'group-selected-read'
  | 'group-receipts'
  | 'group-counters'
  | 'group-directory'
  | 'transmit';

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

async function assembled(
  t: TestContext,
  selected: HistoryKind | null,
  timing: {
    receiveMs?: number;
    countersMs?: number;
    /** Another tab of this device already applied the cut: every receiver
     * turn is idle and reports the open window behind until it is read. */
    behind?: boolean;
  } = {},
) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const log: { operation: Operation; at: number }[] = [];
  const priorities: (string | undefined)[] = [];
  const failures: unknown[] = [];
  let origin = 0;
  let behind = false;
  let groupFailure: Error | null = null;
  const record = (operation: Operation) =>
    log.push({ operation, at: Date.now() - origin });
  const state = {
    generation: 0,
    connected: true,
    session: true,
    online: true,
    visible: true,
    suspended: false,
    liveConnecting: false,
    startupPending: false,
  };
  let queue: TextSendQueue | null = null;
  const sync: MessageSynchronization = new MessageSynchronization({
    state: () => ({ ...state, textPending: queue?.pending ?? false }),
    status() {},
    notice: (text) => failures.push(text),
    complete() {},
    renderPending: () => Promise.resolve(),
    pause() {},
    // A page that takes `receiveMs` and honours its abort signal, so a
    // foreground interruption discards it like the real receiver.
    preloadDirect: (signal, work) => {
      record('account-receive');
      priorities.push(work.priority);
      // Mirrors the controller's `stale` event wired in `messages/index.ts`.
      if (behind) sync.windowBehind('direct');
      const applied = () => {
        record('account-applied');
        return false;
      };
      if (!timing.receiveMs) return Promise.resolve(applied());
      return new Promise<boolean>((resolve, reject) => {
        const timer = setTimeout(() => resolve(applied()), timing.receiveMs);
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(signal.reason as Error);
          },
          { once: true },
        );
      });
    },
    preloadGroups: () => {
      record('group-receive');
      if (groupFailure) {
        const error = groupFailure;
        groupFailure = null;
        return Promise.reject(error);
      }
      return Promise.resolve(false);
    },
    // Counters, sound and read receipts after a page; slow when requested.
    unread: () => {
      record('counters');
      return new Promise<void>((resolve) =>
        setTimeout(resolve, timing.countersMs ?? 0),
      );
    },
    groupProjection: () => {
      record('group-counters');
      return Promise.resolve();
    },
    presence: () => Promise.resolve(),
    refresh: () => Promise.resolve(),
    // Mirrors `refreshChangedSelected` and `GroupReceipt.changed`: an open
    // group reads only itself for content or receipts, and only a general
    // wakeup refreshes the directory; an open private chat probes itself.
    changes: (_work, scope) => {
      if (selected === 'groups') {
        const operations = {
          all: 'group-directory',
          content: 'group-selected-read',
          receipts: 'group-receipts',
        } as const;
        record(operations[scope]);
        return Promise.resolve();
      }
      if (selected === 'direct') {
        record('selected-read');
        behind = false;
        sync.prepareHistory('direct');
      }
      return Promise.resolve();
    },
    changeMaintenance: [
      () => Promise.resolve(),
      () => {
        if (selected !== 'groups') record('group-directory');
        return Promise.resolve();
      },
      () => Promise.resolve(),
    ],
    periodic: () => Promise.resolve(),
    periodicWork: () => Promise.resolve(false),
    pending: () => Promise.resolve([]),
    sendPending: () => Promise.resolve(),
  });
  const text = new TextSendQueue({
    save: () => Promise.resolve(),
    available: () => sync.foregroundReady,
    transmit: async () => {
      const ok = await sync.run(() => {
        record('transmit');
        return Promise.resolve();
      });
      return { ok, more: false };
    },
    changed: () => sync.resume(),
    failed: (error) => failures.push(error),
  });
  queue = text;
  const live = new MessageLiveUpdates({
    selected: () => selected,
    visible: () => state.visible,
    invalidate() {},
    appended() {},
    request: (update, work, scope) => sync.request(update, work, scope),
    inbox: (scope) => sync.requestInbox(scope),
    receive: (scope) => sync.receive(scope),
    projection: (work, scope) => sync.requestProjection(work, scope),
    counters: (scope) => sync.requestCounters(scope),
    previews() {},
    recipients() {},
    external() {},
  });
  t.after(() => {
    text.reset();
    sync.close();
  });
  let now = 0;
  const f = {
    sync,
    text,
    failures,
    failNextGroup: (error: Error) => {
      groupFailure = error;
    },
    /** Times recorded afterwards are relative to the latest event. */
    emit: (event: LiveEvent) => {
      origin = Date.now();
      live.event(event);
    },
    count: (operation: Operation) =>
      log.filter((entry) => entry.operation === operation).length,
    first: (operation: Operation) =>
      log.find((entry) => entry.operation === operation)?.at ?? null,
    /** Advance mocked time in small steps so posted continuations settle. */
    async advance(ms: number, each?: (at: number) => void) {
      for (let step = 0; step < ms; step += 10) {
        t.mock.timers.tick(10);
        now += 10;
        each?.(now);
        await turn();
        await turn();
      }
    },
  };
  // Start from a warm, idle session: the connected live stream resumes the
  // scheduler, and the initial history preparation of both kinds completes
  // before the event under test arrives.
  sync.resume();
  await f.advance(5000);
  assert.deepEqual(
    log.map((entry) => entry.operation).filter((op) => op.endsWith('receive')),
    ['account-receive', 'group-receive'],
    'warm-up prepared both histories',
  );
  log.length = 0;
  behind = timing.behind ?? false;
  return { ...f, priorities };
}

await test('F1: a private append with the chat open is applied once by the account receiver', async (t) => {
  const f = await assembled(t, 'direct');
  f.emit('private-messages');
  await f.advance(3000);
  assert.equal(f.count('selected-read'), 0, 'no selected re-synchronization');
  assert.equal(f.count('account-receive'), 1, 'one account receipt turn');
  assert.deepEqual(f.failures, []);
});

for (const selected of [null, 'direct', 'groups'] as const) {
  await test(`F2: a private append starts account receipt promptly (selected: ${selected ?? 'none'})`, async (t) => {
    const f = await assembled(t, selected);
    f.emit('private-messages');
    await f.advance(2000);
    const started = f.first('account-receive');
    assert.notEqual(started, null, 'account receipt started');
    assert.ok(
      started !== null && started <= promptReceiptMs,
      `account receipt started at ${started} ms, budget ${promptReceiptMs} ms`,
    );
  });
}

for (const sending of [false, true]) {
  await test(`F2: continuous typing${sending ? ' and sending' : ''} does not starve incoming receipt`, async (t) => {
    const f = await assembled(t, 'direct', { receiveMs: 200 });
    let drafts = 0;
    // Producers stay active for the whole window: the composer refreshes the
    // quiet timer every 300 ms, hints arrive every 500 ms and, when sending,
    // a message is queued every 150 ms, faster than one receipt page.
    await f.advance(5000, (at) => {
      if (at % 300 === 0) f.text.deferBackground();
      if (at % 500 === 0) f.emit('private-messages');
      if (sending && at % 150 === 0)
        f.text.enqueue({ id: `d${drafts++}`, peer: 'peer', text: 'hi' });
    });
    assert.ok(f.count('account-applied') > 0, 'incoming receipt committed');
    if (sending) assert.ok(f.count('transmit') > 0, 'sending advanced');
    assert.deepEqual(f.failures, []);
  });
}

const groupCases: {
  name: string;
  selected: HistoryKind | null;
  event: LiveEvent;
  content: boolean;
}[] = [
  {
    name: 'open group, new message',
    selected: 'groups',
    event: 'group-messages',
    content: true,
  },
  {
    name: 'open group, receipt update',
    selected: 'groups',
    event: 'group-receipts',
    content: false,
  },
  {
    name: 'private chat open, group message',
    selected: 'direct',
    event: 'group-messages',
    content: true,
  },
  {
    name: 'no chat open, group message',
    selected: null,
    event: 'group-messages',
    content: true,
  },
];
for (const groupCase of groupCases) {
  await test(`F3: group content does not refresh the group directory (${groupCase.name})`, async (t) => {
    const f = await assembled(t, groupCase.selected);
    f.emit(groupCase.event);
    await f.advance(5000);
    assert.equal(f.count('group-directory'), 0, 'no group directory refresh');
    const open = groupCase.selected === 'groups';
    if (groupCase.content)
      assert.equal(
        f.count(open ? 'group-selected-read' : 'group-receive'),
        1,
        'one group content receipt',
      );
    else assert.equal(f.count('group-receipts'), 1, 'receipts only');
    assert.deepEqual(f.failures, []);
  });
}

await test('slow counters and read receipts after a page never hold the next live receipt', async (t) => {
  // Field capture 22/10: a 4 s post-page follow-up delayed the next messages.
  const f = await assembled(t, 'direct', { countersMs: 3000 });
  f.emit('private-messages');
  await f.advance(500);
  assert.equal(f.count('account-receive'), 1);
  assert.equal(f.count('counters'), 1, 'the first follow-up is still running');
  f.emit('private-messages');
  await f.advance(500);
  const second = f.first('account-receive');
  assert.equal(f.count('account-receive'), 2, 'the next message is received');
  assert.ok(
    second !== null && second <= promptReceiptMs,
    `second receipt started at ${second} ms, budget ${promptReceiptMs} ms`,
  );
});

await test('live receipt asks for interactive authority priority; speculative preparation does not', async (t) => {
  const f = await assembled(t, null);
  assert.deepEqual(f.priorities, [undefined], 'warm-up preparation');
  f.emit('private-messages');
  await f.advance(500);
  assert.deepEqual(f.priorities, [undefined, 'interactive']);
});

await test('an open private chat starts live receipt before the group warm-up timer', async (t) => {
  const f = await assembled(t, 'direct');
  f.sync.requestInbox('groups');
  f.emit('private-messages');
  await f.advance(promptReceiptMs);
  assert.equal(f.count('account-receive'), 1);
  assert.equal(f.count('group-receive'), 0);
  assert.equal(f.priorities.at(-1), 'interactive');
});

await test('group rate-limit backoff delays only group receipt, while authorization denial pauses both', async (t) => {
  const f = await assembled(t, 'direct');
  f.failNextGroup(new AccountError(429, 'Group request limited.'));
  f.sync.requestInbox('groups');
  await f.advance(1100);
  assert.equal(f.count('group-receive'), 1);
  f.emit('private-messages');
  await f.advance(promptReceiptMs);
  assert.equal(f.count('account-receive'), 1);
  assert.equal(f.count('group-receive'), 1);

  f.sync.reset();
  f.failNextGroup(new AccountError(403, 'Device authorization changed.'));
  f.sync.requestInbox('groups');
  await f.advance(2100);
  assert.equal(f.count('group-receive'), 2);
  const privateBefore = f.count('account-receive');
  f.emit('private-messages');
  await f.advance(promptReceiptMs);
  assert.equal(f.count('account-receive'), privateBefore);
});

await test('a tab whose receipt another tab applied reads its open window once and goes idle', async (t) => {
  // Field capture 22/10 (two Opera tabs): the idle tab re-ran its receiver
  // turn every ~0.5 s, held the shared lock and never re-read the open chat.
  const f = await assembled(t, 'direct', { behind: true });
  f.emit('private-messages');
  await f.advance(10000);
  assert.equal(f.count('selected-read'), 1, 'the open window is read once');
  assert.ok(
    f.count('account-receive') <= 2,
    `${f.count('account-receive')} receiver turns, expected at most 2`,
  );
  assert.deepEqual(f.failures, []);
});
