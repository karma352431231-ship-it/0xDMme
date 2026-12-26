import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { SignInWindow } from '../src/client/sign-in/index.ts';

class FakeElement extends EventTarget {
  children: FakeElement[] = [];
  open = false;
  parent: FakeElement | null = null;
  readonly href: string | null;
  constructor(href: string | null = null) {
    super();
    this.href = href;
  }
  setAttribute(): void {}
  focus(): void {}
  append(...nodes: FakeElement[]): void {
    for (const node of nodes) node.parent = this;
    this.children.push(...nodes);
  }
  remove(): void {
    if (!this.parent) return;
    this.parent.children = this.parent.children.filter((node) => node !== this);
  }
  showModal(): void {
    this.open = true;
  }
  close(): void {
    this.open = false;
    this.dispatchEvent(new Event('close'));
  }
  closest(): FakeElement | null {
    return this.href === null ? null : this;
  }
  getAttribute(): string | null {
    return this.href;
  }
}

let shell: FakeElement;
let places: string[];
let visited: string[];
let signIn: SignInWindow;
const page = new EventTarget();

beforeEach(() => {
  shell = new FakeElement();
  places = [];
  visited = [];
  Object.assign(globalThis, {
    Element: FakeElement,
    document: { createElement: () => new FakeElement() },
    window: new EventTarget(),
    location: { hash: '', pathname: '/communities', search: '' },
    history: {
      pushState: (_state: unknown, _title: string, url: string) =>
        visited.push(url),
    },
  });
  signIn = new SignInWindow({
    shell: () => shell as unknown as HTMLElement,
    mount: () => places.push('window'),
  });
  signIn.place(() => places.push('page'));
});

await test('the form moves into the window and returns to the page when it closes', () => {
  signIn.open();
  signIn.open();
  assert.equal(shell.children.length, 1);
  // A page change behind the open window must not take the form away.
  signIn.place(() => places.push('next page'));
  shell.children[0]!.close();
  assert.equal(shell.children.length, 0);
  assert.deepEqual(places, ['page', 'window', 'next page']);
});

await test('signing in closes the window and continues only where the visitor was going', () => {
  signIn.open();
  signIn.sessionChanged(true);
  assert.equal(shell.children.length, 0);
  assert.deepEqual(visited, []);
  signIn.sessionChanged(false);
  signIn.open('/settings/profile');
  signIn.sessionChanged(true);
  assert.deepEqual(visited, ['/settings/profile']);
  // An open account has nothing to sign in to.
  signIn.open();
  assert.equal(shell.children.length, 0);
});

await test('closing the window forgets where it was leading', () => {
  signIn.open('/settings/profile');
  shell.children[0]!.close();
  signIn.open();
  signIn.sessionChanged(true);
  assert.deepEqual(visited, []);
});

function click(href: string, modified = false): boolean {
  const event = Object.assign(new Event('click', { cancelable: true }), {
    button: 0,
    metaKey: modified,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
  });
  Object.defineProperty(event, 'target', { value: new FakeElement(href) });
  document.dispatchEvent(event);
  return event.defaultPrevented;
}

await test('only a confirmed visitor is offered to sign in when following an account link', () => {
  Object.assign(document, {
    addEventListener: page.addEventListener.bind(page),
    dispatchEvent: page.dispatchEvent.bind(page),
  });
  signIn.bind(document, window);
  // The server has not answered, or could not be reached.
  assert.equal(click('/settings'), false);
  signIn.sessionRead(false);
  assert.equal(click('/settings'), false);
  signIn.sessionRead(true);
  assert.equal(click('/communities'), false);
  assert.equal(click('/settings', true), false);
  assert.equal(shell.children.length, 0);
  assert.equal(click('/settings/profile'), true);
  assert.equal(shell.children.length, 1);
  signIn.sessionChanged(true);
  assert.deepEqual(visited, ['/settings/profile']);
  assert.equal(click('/settings'), false);
});
