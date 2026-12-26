import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startMarginScroll } from '../src/client/margin-scroll/index.ts';

function page() {
  const body = {},
    documentElement = {};
  const root = Object.assign(new EventTarget(), { body, documentElement });
  const moved: number[] = [];
  const column = {
    clientHeight: 800,
    scrollBy: ({ top }: { top: number }) => moved.push(top),
  } as unknown as HTMLElement;
  startMarginScroll(() => column, root as unknown as Document);
  startMarginScroll(() => column, root as unknown as Document);
  const wheel = (target: unknown, values: object = {}): void => {
    const event = Object.assign(new Event('wheel'), {
      deltaY: 3,
      deltaMode: 0,
      ctrlKey: false,
      ...values,
    });
    Object.defineProperty(event, 'target', { value: target });
    root.dispatchEvent(event);
  };
  return { body, documentElement, moved, wheel };
}

await test('the wheel over the empty margins scrolls the reading column once', () => {
  const { body, documentElement, moved, wheel } = page();
  wheel(body);
  wheel(documentElement, { deltaY: -3, deltaMode: 1 });
  wheel(body, { deltaY: 1, deltaMode: 2 });
  assert.deepEqual(moved, [3, -48, 800]);
});

await test('columns, dialogs and browser zoom keep their own wheel', () => {
  const { body, moved, wheel } = page();
  wheel({});
  wheel(body, { ctrlKey: true });
  assert.deepEqual(moved, []);
});
