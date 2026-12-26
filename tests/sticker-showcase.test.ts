import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stickerShowcase } from '../src/client/communities/sticker-showcase.ts';
import { stickerLink } from '../src/shared/stickers/index.ts';
import { communityDocument } from './fixtures/community-dom.ts';

const [first, second, third] = [
  crypto.randomUUID(),
  crypto.randomUUID(),
  crypto.randomUUID(),
];

await test('the showcase posts the chosen sticker, keeps it when the pack is read again and offers posting only to who can post', (t) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: communityDocument(),
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'document', previous);
    else Reflect.deleteProperty(globalThis, 'document');
  });
  // The files themselves are read by the browser; here only the choice matters.
  t.mock.method(globalThis, 'fetch', () => new Promise(() => undefined));
  const posted: string[] = [];
  const signal = new AbortController().signal;
  const showcase = stickerShowcase({
    post: (link) => posted.push(link),
    signal,
  });
  const [stage, strip] = [...showcase.node.children],
    [picture, actions] = [...stage!.children],
    [, post] = [...actions!.children];
  assert.ok(strip && picture && post);
  Reflect.set(stage!, 'scrollIntoView', () => undefined);
  const press = (node: Element) => node.dispatchEvent(new Event('click'));

  showcase.show([first, second, third]);
  press(post);
  press(strip.children[1]!);
  press(post);
  showcase.show([third, second]);
  press(post);
  showcase.show([third]);
  press(post);
  assert.deepEqual(
    posted,
    [first, second, second, third].map((id) => stickerLink('public', id)),
  );
  assert.equal(
    strip.children.length,
    1,
    'a single sticker keeps its thumbnail beside the large one',
  );
  showcase.show([]);
  press(post);
  assert.equal(posted.length, 4, 'an empty pack has nothing to post');
  assert.equal(showcase.node.hidden, true);

  const reader = stickerShowcase({ post: null, signal });
  assert.equal(reader.node.children[0]!.children[1]!.children.length, 1);
});
