import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  communityFollowers,
  communityFollowerTab,
} from '../src/shared/community-followers/index.ts';
import { AccountError } from '../src/shared/account/index.ts';
import { knownFollowersText } from '../src/client/communities/followers.ts';
import { addressedPeopleTab } from '../src/client/communities/followers-page.ts';
await test('follower list bounds pages and accepts only public identities and known tabs', () => {
  const profile = { id: crypto.randomUUID(), handle: 'pessoa', avatar: null },
    page = { items: [profile], total: 1, next: null };
  assert.deepEqual(communityFollowers(page), page);
  for (const invalid of [
    { ...page, total: 0 },
    { ...page, items: [profile, profile], total: 2 },
    { ...page, items: [{ ...profile, wallet: 'privada' }] },
    { ...page, items: Array.from({ length: 25 }, () => profile), total: 25 },
  ])
    assert.throws(() => communityFollowers(invalid), AccountError);
  assert.equal(communityFollowerTab('known'), 'known');
  assert.equal(communityFollowerTab('staff'), 'staff');
  for (const role of ['owner', 'moderator', null])
    assert.deepEqual(
      communityFollowers({ ...page, items: [{ ...profile, role }] }).items,
      [{ ...profile, role }],
    );
  assert.throws(
    () =>
      communityFollowers({ ...page, items: [{ ...profile, role: 'admin' }] }),
    AccountError,
  );
  assert.throws(() => communityFollowerTab('private'), AccountError);
});
await test('mutual-profile sentence names up to two and counts the other profiles the reader follows', () => {
  const people = ['ana', 'bia', 'caio'].map((handle) => ({
    id: crypto.randomUUID(),
    handle,
    avatar: null,
  }));
  const cases: [number, number, string][] = [
    [1, 1, 'Followed by @ana'],
    [2, 2, 'Followed by @ana and @bia'],
    [3, 3, 'Followed by @ana, @bia and 1 more you follow'],
    // The page may hold fewer profiles than the total in common.
    [3, 12, 'Followed by @ana, @bia and 10 more you follow'],
  ];
  for (const [shown, total, text] of cases)
    assert.equal(
      knownFollowersText({ items: people.slice(0, shown), total, next: null }),
      text,
    );
});
await test('the people page opens on the followers unless its address asks for profiles in common', () => {
  for (const [query, tab] of [
    ['view=followers', 'all'],
    ['view=followers&tab=known', 'known'],
    ['view=followers&tab=blocked', 'all'],
  ] as const)
    assert.equal(addressedPeopleTab(new URLSearchParams(query)), tab);
});
