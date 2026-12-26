import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  activityGroups,
  replyQuote,
  startActivity,
} from '../src/client/activity/index.ts';
import type { ActivitySources } from '../src/client/activity/index.ts';
import {
  activityReceipts,
  hasUnseenNotices,
  markAllSeen,
} from '../src/client/activity/receipts.ts';
import { empty } from '../src/client/activity/sources.ts';
import type { Snapshot } from '../src/client/activity/sources.ts';
import type { AccountSession } from '../src/shared/account/index.ts';

const session = { accountId: 'a', deviceId: 'd', csrf: 'c' } as AccountSession;
const peer = { accountId: 'p', name: 'Ana', address: '0x1', ecosystem: 'evm' };

function sources(overrides: Partial<ActivitySources> = {}): ActivitySources {
  return {
    requests: () => Promise.resolve([peer, { ...peer, accountId: 'q' }]),
    respondRequest: () => Promise.resolve(),
    groupInvites: () =>
      Promise.resolve([{ id: 'g', kind: 'invite' as const, actor: 'Caio' }]),
    respondGroupInvite: () => Promise.resolve(),
    replies: () =>
      Promise.resolve([
        {
          reply: 'r',
          community: 'c',
          createdAt: '2026-10-09T10:00:00Z',
          preview: null,
        },
      ]),
    markRepliesRead: () => Promise.resolve(),
    transfers: () => Promise.resolve([]),
    missedCalls: () => Promise.resolve([]),
    clearMissedCalls: () => Promise.resolve(),
    ...overrides,
  };
}

await test('counter adds requests, invitations, replies and transfers', async () => {
  const counts: number[] = [];
  const activity = startActivity(sources(), {
    countChanged: (count) => counts.push(count),
  });
  activity.setSession(session);
  await activity.refresh();
  assert.equal(counts.at(-1), 4);
});

await test('one failed source cannot hide the others', async () => {
  const counts: number[] = [];
  const activity = startActivity(
    sources({ requests: () => Promise.reject(new Error('Sem conexão')) }),
    { countChanged: (count) => counts.push(count) },
  );
  activity.setSession(session);
  await activity.refresh();
  assert.equal(counts.at(-1), 2);
});

await test('no session means no reads and switching accounts clears the counter', async () => {
  let reads = 0;
  const counts: number[] = [];
  const activity = startActivity(
    sources({
      requests: () => {
        reads++;
        return Promise.resolve([peer]);
      },
    }),
    { countChanged: (count) => counts.push(count) },
  );
  await activity.refresh();
  assert.equal(reads, 0);
  activity.setSession(session);
  await activity.refresh();
  activity.setSession({ ...session, accountId: 'b' });
  assert.equal(counts.at(-1), 0);
});

await test('filters: Requests groups pending responses and Publications holds the content cards', () => {
  for (const [filter, groups] of [
    [
      'all',
      [
        'requests',
        'calls',
        'invites',
        'content',
        'mentions',
        'transfers',
        'moderation',
      ],
    ],
    ['requests', ['requests', 'invites', 'transfers']],
    ['replies', ['content']],
    ['mentions', ['mentions']],
  ] as const)
    assert.deepEqual(activityGroups(filter), groups);
});

await test('reply appears directly in Activity; hidden and deleted replies expose no text', () => {
  for (const [preview, expected] of [
    [null, ''],
    [{ text: 'Concordo!', media: false, status: 'visible' }, 'Concordo!'],
    [{ text: '', media: true, status: 'visible' }, 'Sent media.'],
    [
      { text: '', media: false, status: 'removed' },
      'Reply hidden by moderation.',
    ],
    [
      { text: '', media: false, status: 'deleted' },
      'Reply deleted by the author.',
    ],
  ] as const)
    assert.equal(replyQuote(preview), expected);
});

await test('read notifications remain in history and are excluded from the counter', async () => {
  const counts: number[] = [];
  const activity = startActivity(
    sources({
      replies: () =>
        Promise.resolve([
          {
            reply: 'r',
            community: 'c',
            createdAt: '2026-10-12T10:00:00Z',
            read: true,
            preview: null,
          },
        ]),
      moderation: () =>
        Promise.resolve([
          { id: 'm', title: 'Análise', reason: 'Resultado', read: true },
        ]),
    }),
    { countChanged: (count) => counts.push(count) },
  );
  activity.setSession(session);
  await activity.refresh();
  assert.equal(counts.at(-1), 3);
});

await test('grouped upvotes count each unread arrival and deduplicate repeated reads', async () => {
  const first = {
    id: '11111111-1111-4111-a111-111111111111',
    actor: {
      id: '22222222-2222-4222-a222-222222222222',
      handle: 'voter',
      avatar: null,
    },
    post: '33333333-3333-4333-a333-333333333333',
    community: '44444444-4444-4444-a444-444444444444',
    kind: 'reply' as const,
    text: 'Current reply',
    createdAt: new Date().toISOString(),
    read: false,
  };
  let items = [first, { ...first, id: '55555555-5555-4555-a555-555555555555' }];
  const counts: number[] = [];
  const activity = startActivity(
    sources({
      requests: () => Promise.resolve([]),
      groupInvites: () => Promise.resolve([]),
      replies: () => Promise.resolve([]),
      upvotes: () => Promise.resolve(items),
    }),
    { countChanged: (count) => counts.push(count) },
  );
  activity.setSession(session);
  await activity.refresh();
  assert.equal(counts.at(-1), 2);
  await activity.refresh();
  assert.equal(counts.at(-1), 2);
  items = items.map((item) => ({ ...item, read: true }));
  await activity.refresh();
  assert.equal(counts.at(-1), 0);
  items = [...items, { ...first, id: '66666666-6666-4666-a666-666666666666' }];
  await activity.refresh();
  assert.equal(counts.at(-1), 1);
  activity.setSession(null);
});

const loaded = (...items: unknown[]) => ({ items, problem: '' });
/** One new and one seen notice per kind, beside items that wait for an answer. */
function mixedNotices(): Snapshot {
  const pair = [{ id: 'new' }, { id: 'old', read: true }];
  return {
    ...empty(),
    requests: loaded(peer),
    calls: loaded({ id: 'call' }),
    replies: loaded({ reply: 'new' }, { reply: 'old', read: true }),
    upvotes: loaded(...pair),
    follows: loaded(...pair),
    mentions: loaded(...pair),
    moderation: loaded(...pair),
  } as Snapshot;
}

await test('mark all sends only new notices, and one failed kind does not stop the others', async () => {
  const marked: string[] = [];
  const mark = (kind: string) => (ids: readonly string[]) => {
    marked.push(`${kind}:${ids.join()}`);
    return Promise.resolve();
  };
  const all = {
    markRepliesRead: mark('replies'),
    markUpvotesRead: mark('upvotes'),
    markFollowsRead: mark('follows'),
    markMentionsRead: mark('mentions'),
    markModerationRead: mark('moderation'),
  };
  await markAllSeen(mixedNotices(), activityReceipts(all));
  assert.deepEqual(marked, [
    'replies:new',
    'upvotes:new',
    'follows:new',
    'mentions:new',
    'moderation:new',
  ]);
  marked.length = 0;
  await assert.rejects(
    markAllSeen(
      mixedNotices(),
      activityReceipts({
        ...all,
        markRepliesRead: () => Promise.reject(new Error('Offline')),
      }),
    ),
    /Offline/,
  );
  assert.equal(marked.length, 4);
});

await test('mark all is offered for new notices, not for items that wait for an answer', () => {
  assert.equal(hasUnseenNotices(mixedNotices()), true);
  assert.equal(
    hasUnseenNotices({
      ...empty(),
      requests: loaded(peer),
      calls: loaded({ id: 'call' }),
    } as Snapshot),
    false,
  );
});
