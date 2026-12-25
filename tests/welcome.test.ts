import assert from 'node:assert/strict';
import { test } from 'node:test';
import { plainWorkspace } from '../src/client/app/panel-route.ts';
import { spotlightCommunities } from '../src/client/communities/spotlight.ts';
import {
  Welcome,
  welcomeMarkup,
  welcomeState,
} from '../src/client/welcome/index.ts';

await test('the home page appears only for a confirmed visitor', () => {
  const visitor = {
    home: true,
    connected: false,
    localHistory: false,
    firstVisit: false,
    answer: 'signed-out',
  } as const;
  const cases = [
    [visitor, 'shown'],
    [{ ...visitor, answer: 'waiting' }, 'checking'],
    [{ ...visitor, answer: 'waiting', firstVisit: true }, 'shown'],
    // Without an answer the reconnecting screen stays: nobody is signed out.
    [{ ...visitor, answer: 'unknown' }, 'off'],
    [{ ...visitor, connected: true }, 'off'],
    [{ ...visitor, localHistory: true }, 'off'],
    [{ ...visitor, home: false }, 'off'],
  ] as const;
  for (const [input, expected] of cases)
    assert.equal(welcomeState(input), expected, JSON.stringify(input));
});

await test('post-quantum protection is promised only by an app that uses it', () => {
  const claims = /quantum|ML-KEM|X25519|recovery code/iu;
  assert.match(welcomeMarkup(true), claims);
  assert.doesNotMatch(welcomeMarkup(false), claims);
});

await test('a shared post, community, profile or DM link opens its content, not the home page', () => {
  for (const address of ['/', '/chats', '/split', '/split/feed'])
    assert.equal(plainWorkspace(address), true, address);
  for (const address of [
    '#split?layout=split&profile=mia',
    '#split?layout=split&slug=art',
    '#split?layout=split&dm=',
  ])
    assert.equal(plainWorkspace(address), false, address);
});

await test('the home page ranking shows only communities in use this week, never NSFW ones', () => {
  const item = (name: string, participants: number, nsfw = false) =>
    ({
      participants,
      community: { name, classification: { nsfw, topics: [] } },
    }) as unknown as Parameters<typeof spotlightCommunities>[0][number];
  const shown = spotlightCommunities([
    item('busy', 9),
    item('adult', 8, true),
    item('quiet', 0),
    ...['a', 'b', 'c', 'd', 'e'].map((name) => item(name, 1)),
  ]);
  assert.deepEqual(
    shown.map(({ community }) => community.name),
    ['busy', 'a', 'b', 'c', 'd'],
  );
});

await test('the ranking is read only while the page is on screen, once per visit', () => {
  const host = {} as HTMLElement;
  const page = { querySelector: () => host, isConnected: true };
  const reads: AbortSignal[] = [];
  const welcome = new Welcome({
    shell: () => null,
    firstVisit: false,
    protectedMessaging: false,
    ranking: (_host, signal) => reads.push(signal),
    changed: () => {},
  });
  Object.assign(welcome, { page });
  welcome.routed(true);
  assert.equal(reads.length, 0);
  welcome.sessionRead(true);
  welcome.routed(true);
  assert.equal(reads.length, 1);
  welcome.sessionChanged(true);
  assert.equal(reads[0]?.aborted, true);
  // A page the router already replaced is not read again.
  page.isConnected = false;
  welcome.sessionChanged(false);
  assert.equal(reads.length, 1);
});
