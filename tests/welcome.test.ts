import assert from 'node:assert/strict';
import { test } from 'node:test';
import { plainWorkspace } from '../src/client/app/panel-route.ts';
import { welcomeMarkup, welcomeState } from '../src/client/welcome/index.ts';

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
