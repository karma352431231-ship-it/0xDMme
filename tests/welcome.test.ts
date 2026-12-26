import assert from 'node:assert/strict';
import { test } from 'node:test';
import { plainWorkspace } from '../src/client/app/panel-route.ts';
import { welcomeMarkup, welcomeState } from '../src/client/welcome/index.ts';
import { guidePlace, stopPositions } from '../src/client/welcome/page-guide.ts';
import {
  rankingSteps,
  standings,
} from '../src/client/welcome/ranking-example.ts';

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

await test('the example ranking keeps its promise: fewest followers, from last place to first', () => {
  const at = (step: number) =>
    standings(step).toSorted((a, b) => a.place - b.place);
  const first = at(0),
    last = at(rankingSteps - 1);
  assert.equal(first.at(-1)?.name, 'Sharki Classic');
  assert.equal(last[0]?.name, 'Sharki Classic');
  assert.equal(
    last[0]?.followers,
    Math.min(...last.map(({ followers }) => followers)),
  );
  for (let step = 0; step < rankingSteps; step++)
    assert.deepEqual(
      at(step).map(({ place }) => place),
      [0, 1, 2, 3, 4],
      `step ${step}`,
    );
});

await test('the example ranking says it is an example', () => {
  assert.match(
    welcomeMarkup(false),
    /class="welcome-board-head">.*<span>Example<\/span>/u,
  );
});

await test('the summary has one stop per section, in every build', () => {
  for (const protectedMessaging of [true, false]) {
    const markup = welcomeMarkup(protectedMessaging),
      count = (pattern: RegExp) => [...markup.matchAll(pattern)].length;
    assert.equal(
      count(/data-guide-stop=/gu),
      count(/<section class="welcome-(?:hero|section)/gu),
      `protected: ${protectedMessaging}`,
    );
  }
});

await test('every stop of the summary can be reached, even in a tall window', () => {
  const tops = [-64, 800, 1600, 2400, 3000];
  for (const end of [2900, 2300, 1500]) {
    const positions = stopPositions(tops, end);
    assert.equal(positions[0], 0);
    assert.equal(positions.at(-1), end);
    positions.forEach((position, index) =>
      assert.equal(guidePlace(positions, position), index, `end ${end}`),
    );
  }
});

await test('Ping rests on a stop while it is read and only moves forward', () => {
  const positions = stopPositions([0, 1000, 2000], 1800);
  assert.equal(guidePlace(positions, 500), 0);
  let previous = 0;
  for (let y = 0; y <= 1800; y += 10) {
    const place = guidePlace(positions, y);
    assert.ok(place >= previous && place <= 2, String(y));
    previous = place;
  }
  assert.equal(previous, 2);
});
