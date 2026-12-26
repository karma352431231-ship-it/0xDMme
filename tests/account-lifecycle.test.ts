import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { randomUUID } from 'node:crypto';
import { build } from 'esbuild';
import type { startAccount } from '../src/client/account/index.ts';
import type { AccountSession } from '../src/shared/account/index.ts';
import { Wallet } from 'ethers';
import { createIdentity, openFrom } from '../src/client/device-keys/index.ts';
import { createWalletRecovery } from '../src/client/wallet-recovery/index.ts';
import { openingTicket } from '../src/shared/wallet-opening/index.ts';
import { sealedSecret } from '../src/shared/devices/index.ts';
import {
  recoveryMessage,
  transferContext,
} from '../src/shared/wallet-recovery/index.ts';
import {
  emptyProfile,
  sealProfile,
} from '../src/client/account-profile/index.ts';
import { CommunityNode } from './fixtures/community-dom.ts';

const bundle = await build({
  entryPoints: ['src/client/account/index.ts'],
  bundle: true,
  write: false,
  platform: 'browser',
  format: 'iife',
  globalName: 'Account',
});
const source = bundle.outputFiles[0]?.text;
if (!source) throw new Error('Build de teste ausente.');
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
/** Crypto and I/O can outlive hundreds of empty event-loop turns on CI. */
async function until(condition: () => boolean): Promise<void> {
  const deadline = performance.now() + 2000;
  while (!condition() && performance.now() < deadline)
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function optionalAccountOptions(
  options: Pick<
    Parameters<typeof scope>[0],
    'privateKey' | 'deviceKeysLost' | 'mobileOpening' | 'saveProfile' | 'signIn'
  >,
) {
  return {
    ...(options.privateKey ? { privateKey: options.privateKey } : {}),
    ...(options.deviceKeysLost
      ? { deviceKeysLost: options.deviceKeysLost }
      : {}),
    ...(options.mobileOpening ? { mobileOpening: options.mobileOpening } : {}),
    ...(options.saveProfile ? { saveProfile: options.saveProfile } : {}),
    ...(options.signIn ? { signIn: options.signIn } : {}),
  };
}
function scope(options: {
  signIn?: () => void;
  accounts?: Promise<unknown>;
  signature?: Promise<unknown>;
  login?: Promise<unknown>;
  hash?: string;
  pathname?: string;
  challenge?: Promise<unknown>;
  handoffSign?: Promise<unknown>;
  sessionResponse?: Promise<Response>;
  navigationType?: string;
  historyState?: unknown;
  historyRejected?: boolean;
  challengeFailure?: number;
  storage?: Map<string, string>;
  storageRejected?: boolean;
  clock?: { now: number };
  approvalResponse?: Promise<Response>;
  approvalDocument?: string;
  approvalRejection?: string;
  privateKey?: Parameters<typeof startAccount>[0]['privateKey'];
  deviceKeysLost?: () => boolean;
  walletSigner?: Wallet;
  handoffSubmit?: (input: unknown) => void;
  mobileOpening?: true;
  handoffStatus?: Promise<Response>;
  saveProfile?: Parameters<typeof startAccount>[0]['saveProfile'];
}) {
  const address = options.walletSigner?.address ?? `0x${'1'.repeat(40)}`;
  const listeners = new Map<string, () => void>();
  const requests: string[] = [];
  const inputs = new Map<string, unknown>();
  const navigated: string[] = [];
  const providerRequests: string[] = [];
  const historyWrites: unknown[] = [];
  const storage = options.storage ?? new Map<string, string>();
  const storedBeforeHistory: boolean[] = [];
  const photoUrls: string[] = [],
    revokedPhotos: string[] = [];
  class LocalUrl extends URL {
    static override createObjectURL() {
      const url = `blob:synthetic-private-${photoUrls.length}`;
      photoUrls.push(url);
      return url;
    }
    static override revokeObjectURL(url: string) {
      revokedPhotos.push(url);
    }
  }
  class ProfileInput extends CommunityNode {
    name = '';
  }
  class AvatarNode extends CommunityNode {
    set src(value: string) {
      this.setAttribute('src', value);
    }
  }
  const nameForm = new EventTarget(),
    preferencesForm = new EventTarget();
  const nameInput = new ProfileInput('input'),
    onlineInput = new ProfileInput('input');
  onlineInput.name = 'online';
  const avatar = new AvatarNode();
  class LocalDate extends Date {
    static override now() {
      return options.clock?.now ?? Date.now();
    }
  }
  const location = {
    origin: 'https://0xdmme.app',
    pathname: options.pathname ?? '/',
    hash: options.hash ?? '',
    assign: (url: string) => navigated.push(url),
  };
  const window = Object.assign(new EventTarget(), {
    ethereum: {
      isMetaMask: true,
      request(input: { method: string; params?: unknown[] }): Promise<unknown> {
        providerRequests.push(input.method);
        if (input.method === 'eth_requestAccounts')
          return options.accounts ?? Promise.resolve([address]);
        if (input.method === 'eth_accounts') return Promise.resolve([address]);
        if (input.method === 'eth_chainId') return Promise.resolve('0x1');
        if (options.walletSigner && typeof input.params?.[0] === 'string')
          return options.walletSigner.signMessage(
            Uint8Array.from(
              input.params[0].slice(2).match(/.{2}/gu) ?? [],
              (byte) => Number.parseInt(byte, 16),
            ),
          );
        return options.signature ?? Promise.resolve(`0x${'a'.repeat(130)}`);
      },
      on(event: string, listener: () => void) {
        listeners.set(event, listener);
      },
      removeListener(event: string) {
        listeners.delete(event);
      },
    },
    setTimeout(callback: () => void, delay = 0) {
      const id = ++timerId;
      // Browsers cannot represent a timeout above the signed 32-bit limit.
      timers.set(id, {
        callback,
        delay: delay > 2_147_483_647 ? 1 : delay,
      });
      return id;
    },
    clearTimeout(id: number) {
      timers.delete(id);
    },
  });
  Object.assign(window, { backpack: { ethereum: window.ethereum } });
  let documentRemoved = false;
  const approvalDocument = {
    textContent: options.approvalDocument,
    getAttribute: (name: string) =>
      name === 'data-rejected' ? (options.approvalRejection ?? null) : null,
    remove: () => {
      documentRemoved = true;
    },
  };
  const timers = new Map<number, { callback: () => void; delay: number }>();
  let timerId = 0;
  const button = Object.assign(new EventTarget(), {
    dataset: { wallet: 'MetaMask' },
    disabled: false,
    hidden: false,
  });
  const approve = Object.assign(new EventTarget(), {
    disabled: false,
    hidden: false,
    textContent: '',
  });
  const picker = Object.assign(new EventTarget(), {
    hidden: false,
    setAttribute: () => {},
    focus: () => {},
  });
  const walletList = { hidden: true };
  const status = { textContent: '' };
  const diagnostic = { textContent: '' };
  const intro = { hidden: false, textContent: '' };
  const manual = { hidden: false };
  const purpose = { hidden: false };
  const diagnosticsPanel = { hidden: false };
  const returnPanel = { hidden: true };
  const returnCandidate = { textContent: '' };
  const returnConfirm = Object.assign(new EventTarget(), {
    hidden: true,
    disabled: false,
  });
  const nodes = new Map<string, unknown>([
    ['[data-wallet-approve]', approve],
    ['[data-wallet-picker-toggle]', picker],
    ['[data-wallet-picker]', walletList],
    ['[data-account-status]', status],
    ['[data-wallet-diagnostic]', diagnostic],
    ['[data-account-intro]', intro],
    ['[data-wallet-manual]', manual],
    ['[data-wallet-purpose]', purpose],
    ['[data-wallet-diagnostics]', diagnosticsPanel],
    ['[data-wallet-return]', returnPanel],
    ['[data-wallet-candidate]', returnCandidate],
    ['[data-wallet-confirm]', returnConfirm],
    ['[data-name-form]', nameForm],
    ['[data-preferences]', preferencesForm],
    ['input[name="display-name"]', nameInput],
    ['input[name="online"]', onlineInput],
  ]);
  const attributes = new Map<string, string>();
  let renderCount = 0;
  const mounted = {
    innerHTML: '',
    addEventListener: () => {},
    setAttribute: (name: string, value: string) => {
      renderCount++;
      attributes.set(name, value);
    },
    querySelector: (selector: string) => nodes.get(selector) ?? null,
    querySelectorAll: (selector: string) =>
      selector === 'input'
        ? [nameInput, onlineInput]
        : selector === 'button'
          ? [button, approve]
          : selector === '[data-wallet]'
            ? [button]
            : [],
  };
  const session: AccountSession = {
    accountId: randomUUID(),
    ecosystem: 'evm',
    address,
    name: '',
    deviceId: randomUUID(),
    deviceState: 'pending',
    historyAuthorized: false,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    csrf: 'c'.repeat(64),
    profileRevision: 0,
  };
  const loginStorage = new Map<string, string>([
    ['hash-talk:login-device', session.deviceId],
  ]);
  const states: unknown[] = [];
  const challengeResponse = async () => {
    if (options.challengeFailure)
      return Response.json(
        { error: 'Pedido rejeitado.' },
        { status: options.challengeFailure },
      );
    return Response.json(
      options.challenge
        ? await options.challenge
        : { id: randomUUID(), message: 'synthetic login' },
    );
  };
  const responses = new Map<string, () => Promise<Response>>([
    [
      '/api/account/approval-request',
      () => options.approvalResponse ?? Promise.resolve(Response.json(null)),
    ],
    [
      '/api/account/handoff-status',
      () => options.handoffStatus ?? Promise.resolve(Response.json(null)),
    ],
    [
      '/api/account/session',
      async () =>
        options.sessionResponse ?? new Response('{}', { status: 401 }),
    ],
    ['/api/account/challenge', challengeResponse],
    ['/api/account/handoff-challenge', challengeResponse],
    [
      '/api/account/handoff-sign',
      async () =>
        Response.json(
          options.handoffSign
            ? await options.handoffSign
            : { status: 'signed' },
        ),
    ],
    [
      '/api/account/login',
      async () => Response.json(options.login ? await options.login : session),
    ],
  ]);
  const api = runInNewContext(`${source}\nAccount;`, {
    window,
    Event,
    CustomEvent,
    URL: LocalUrl,
    Blob,
    HTMLInputElement: ProfileInput,
    TextEncoder,
    TextDecoder,
    btoa,
    atob,
    DOMException,
    setTimeout,
    clearTimeout,
    URLSearchParams,
    crypto,
    AbortController,
    AbortSignal,
    Response,
    location,
    navigator: { userAgent: 'Android' },
    history: {
      state: options.historyState ?? null,
      replaceState: (_state: unknown, _title: string, hash: string) => {
        if (options.historyRejected) throw new Error('History blocked');
        historyWrites.push(_state);
        storedBeforeHistory.push(storage.size > 0);
        location.hash = hash;
      },
    },
    performance: {
      getEntriesByType: () => [{ type: options.navigationType ?? 'navigate' }],
    },
    document: Object.assign(new EventTarget(), {
      activeElement: null,
      querySelectorAll: () => [],
      createElement: (tag: string) => new AvatarNode(tag),
      getElementById: (id: string) =>
        id === 'account-avatar'
          ? avatar
          : id === 'xdmme-wallet-approval-request' &&
              options.approvalDocument !== undefined
            ? approvalDocument
            : null,
    }),
    localStorage: {
      getItem: (key: string) => loginStorage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (options.storageRejected && options.pathname === '/wallet.html')
          throw new Error('LocalStorage blocked');
        loginStorage.set(key, value);
      },
      removeItem: (key: string) => {
        loginStorage.delete(key);
      },
    },
    sessionStorage: {
      getItem: (key: string) => {
        if (options.storageRejected) throw new Error('Storage blocked');
        return storage.get(key) ?? null;
      },
      setItem: (key: string, value: string) => {
        if (options.storageRejected) throw new Error('Storage blocked');
        storage.set(key, value);
      },
      removeItem: (key: string) => {
        if (options.storageRejected) throw new Error('Storage blocked');
        storage.delete(key);
      },
    },
    Date: LocalDate,
    async fetch(path: string, init?: RequestInit) {
      requests.push(path);
      if (typeof init?.body === 'string')
        inputs.set(path, JSON.parse(init.body) as unknown);
      if (path === '/api/account/handoff-opening-submit')
        options.handoffSubmit?.(inputs.get(path));
      return responses.get(path)?.() ?? Response.json({ status: 'signed-out' });
    },
  }) as { startAccount: typeof startAccount };
  const account = api.startAccount({
    changed: (value) => states.push(value),
    ...optionalAccountOptions(options),
  });
  account.mount(mounted as unknown as HTMLElement);
  return {
    account,
    states,
    requests,
    loginStorage,
    session,
    status,
    diagnostic,
    approve,
    picker,
    walletList,
    intro,
    manual,
    purpose,
    diagnosticsPanel,
    returnPanel,
    returnConfirm,
    returnCandidate,
    view: mounted,
    attributes,
    navigated,
    providerRequests,
    historyWrites,
    storage,
    storedBeforeHistory,
    inputs,
    responses,
    nameForm,
    nameInput,
    preferencesForm,
    onlineInput,
    photoUrls,
    revokedPhotos,
    get renderCount() {
      return renderCount;
    },
    announceWallet: () =>
      window.dispatchEvent(
        new CustomEvent('eip6963:announceProvider', {
          detail: {
            info: {
              uuid: randomUUID(),
              name: 'Synthetic Wallet',
              rdns: 'app.synthetic',
            },
            provider: window.ethereum,
          },
        }),
      ),
    documentRemoved: () => documentRemoved,
    confirmApproval: () => approve.dispatchEvent(new Event('click')),
    incoming: (ticket = 'b'.repeat(64)) => {
      location.hash = `#configuracoes?ticket=${ticket}&wallet=MetaMask&ecosystem=evm`;
      window.dispatchEvent(new Event('hashchange'));
    },
    click: () => button.dispatchEvent(new Event('click')),
    changed: () => listeners.get('accountsChanged')?.(),
    expire: () => {
      for (const timer of [...timers.values()]) timer.callback();
    },
    nextTimer: () => {
      const next = [...timers.entries()].sort(
        (a, b) => a[1].delay - b[1].delay,
      )[0];
      assert.ok(next);
      timers.delete(next[0]);
      return next[1];
    },
    resume: () => window.dispatchEvent(new Event('focus')),
    networkReturned: () =>
      window.dispatchEvent(new Event('0xdmme-network-online')),
    dispose: () => window.dispatchEvent(new Event('pagehide')),
  };
}

await test('400-day session stays connected across timers and, when the server stops extending it, expires only at the full deadline', async () => {
  const clock = { now: Date.now() };
  const lifetime = 400 * 24 * 60 * 60 * 1000;
  const expiresAt = clock.now + lifetime;
  const restored = deferred<Response>();
  const browser = scope({
    clock,
    sessionResponse: restored.promise,
    privateKey: () => Promise.resolve(null),
  });
  restored.resolve(
    Response.json({
      ...browser.session,
      expiresAt: new Date(expiresAt).toISOString(),
    }),
  );
  await tick();
  assert.equal(browser.attributes.get('data-connected'), 'true');
  for (let step = 0; step < 20 && clock.now < expiresAt; step++) {
    const timer = browser.nextTimer();
    assert.ok(timer.delay > 0 && timer.delay <= 2_147_483_647);
    clock.now += timer.delay;
    assert.ok(clock.now <= expiresAt);
    timer.callback();
    assert.equal(
      browser.attributes.get('data-connected'),
      clock.now < expiresAt ? 'true' : 'false',
    );
  }
  assert.equal(clock.now, expiresAt);
  assert.equal(browser.attributes.get('data-connected'), 'false');
  assert.match(browser.status.textContent, /Session expired/u);
  browser.dispose();
});

await test('opening without a connection keeps trying and signs in by itself instead of asking for the wallet', async () => {
  const browser = scope({
    sessionResponse: Promise.reject(new TypeError('Synthetic offline start')),
    privateKey: () => Promise.resolve(null),
  });
  const asked = () =>
    browser.requests.filter((path) => path === '/api/account/session').length;
  await until(() => browser.attributes.get('data-reconnecting') === 'true');
  assert.equal(browser.attributes.get('data-reconnecting'), 'true');
  assert.equal(browser.picker.hidden, true);
  assert.equal(
    browser.status.textContent,
    'Could not connect. Trying again automatically…',
  );
  browser.nextTimer().callback();
  await until(() => asked() === 2 && browser.account.canActivate());
  assert.equal(browser.attributes.get('data-reconnecting'), 'true');

  browser.responses.set('/api/account/session', () =>
    Promise.resolve(Response.json(browser.session)),
  );
  browser.networkReturned();
  await until(() => browser.attributes.get('data-connected') === 'true');
  assert.equal(browser.attributes.get('data-connected'), 'true');
  assert.equal(browser.attributes.get('data-reconnecting'), 'false');
  assert.equal(asked(), 3);
  browser.networkReturned();
  await tick();
  assert.equal(asked(), 3);
  browser.dispose();
});

await test('when the connection returns to a signed-out device, the wallet is offered again', async () => {
  const browser = scope({
    sessionResponse: Promise.reject(new TypeError('Synthetic offline start')),
  });
  await until(() => browser.attributes.get('data-reconnecting') === 'true');
  browser.responses.set('/api/account/session', () =>
    Promise.resolve(new Response('{}', { status: 401 })),
  );
  browser.networkReturned();
  await until(() => browser.attributes.get('data-reconnecting') === 'false');
  assert.equal(browser.picker.hidden, false);
  assert.equal(browser.status.textContent, 'Connect your wallet to sign in.');
  browser.dispose();
});

await test('restoring a session opens only local keys; a new login may request the wallet', async () => {
  const modes: string[] = [];
  const restored = {
    accountId: randomUUID(),
    deviceId: randomUUID(),
    ecosystem: 'evm',
    address: '0x' + '1'.repeat(40),
    csrf: 'c'.repeat(64),
    name: '',
    deviceState: 'pending',
    historyAuthorized: false,
    walletConfirmed: true,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    profileRevision: 0,
  };
  const browser = scope({
    sessionResponse: Promise.resolve(Response.json(restored)),
    privateKey: (_session, mode) => {
      modes.push(mode);
      return Promise.resolve(null);
    },
  });
  await tick();
  assert.deepEqual(modes, ['restore']);
  assert.equal(browser.account.canActivate(), true);
  assert.match(browser.status.textContent, /Session connected/);
  assert.equal(browser.attributes.get('data-connected'), 'true');
  browser.click();
  await tick();
  assert.deepEqual(modes, ['restore', 'login']);
  browser.dispose();
});

await test('previous session preserves the signed request and its confirmation when restoring the tab', async () => {
  const restored = deferred<Response>();
  const browser = scope({
    sessionResponse: restored.promise,
    mobileOpening: true,
    privateKey: () => Promise.resolve(null),
    handoffStatus: Promise.resolve(
      Response.json({
        address: '0x' + '1'.repeat(40),
        ecosystem: 'evm',
        expiresAt: new Date(Date.now() + 300000).toISOString(),
        serverTime: new Date().toISOString(),
      }),
    ),
  });
  browser.account.mount(browser.view as unknown as HTMLElement, 'login');
  restored.resolve(Response.json(browser.session));
  await tick();
  assert.equal(browser.returnPanel.hidden, false);
  assert.equal(browser.attributes.get('data-connected'), 'false');
  assert.equal(browser.returnConfirm.hidden, false);
  assert.match(browser.returnCandidate.textContent, /Verified address/u);
  assert.equal(
    (browser.view as typeof browser.view & { hidden: boolean }).hidden,
    false,
  );
  assert.equal(
    browser.requests.includes('/api/account/handoff-confirm'),
    false,
  );
  assert.deepEqual(browser.navigated, []);
  browser.dispose();
});

await test('a visitor chooses the wallet in the sign-in window, and the page only opens it', async () => {
  let opened = 0;
  const browser = scope({ signIn: () => opened++ });
  const view = browser.view as unknown as HTMLElement;
  await tick();
  assert.equal(opened, 0, 'nothing waits for a confirmation');
  browser.picker.dispatchEvent(new Event('click'));
  assert.equal(opened, 1);
  assert.equal(browser.walletList.hidden, true);
  browser.account.mount(view, 'window');
  assert.equal(browser.walletList.hidden, false);
  assert.equal(browser.picker.hidden, true);
  browser.account.mount(view, 'login');
  assert.equal(browser.walletList.hidden, true);
  assert.equal(browser.picker.hidden, false);
  browser.dispose();
});

await test('returning from the wallet app without a session opens the window on the address to confirm', async () => {
  let opened = 0;
  const browser = scope({
    signIn: () => opened++,
    handoffStatus: Promise.resolve(
      Response.json({
        address: '0x' + '1'.repeat(40),
        ecosystem: 'evm',
        expiresAt: new Date(Date.now() + 300000).toISOString(),
        serverTime: new Date().toISOString(),
      }),
    ),
  });
  await tick();
  assert.equal(opened, 1);
  browser.account.mount(browser.view as unknown as HTMLElement, 'window');
  assert.equal(browser.returnPanel.hidden, false);
  assert.equal(browser.returnConfirm.hidden, false);
  assert.equal(browser.walletList.hidden, true);
  browser.dispose();
});

await test('a prompt resolved after its deadline creates no challenge and accumulates no requests', async () => {
  const accounts = deferred<unknown>();
  const browser = scope({ accounts: accounts.promise });
  await tick();
  browser.click();
  await tick();
  assert.equal(browser.account.canActivate(), false);
  browser.expire();
  browser.click();
  accounts.resolve([browser.session.address]);
  await tick();
  assert.deepEqual(browser.requests, [
    '/api/account/session',
    '/api/account/handoff-status',
  ]);
  assert.equal(browser.account.canActivate(), true);
  browser.dispose();
});

await test('a browser that lost its device keys signs in under a new device id and forgets the id on sign-out', async () => {
  const device = (browser: ReturnType<typeof scope>) =>
    (browser.inputs.get('/api/account/challenge') as { deviceId: string })
      .deviceId;
  const intact = scope({ deviceKeysLost: () => false });
  await tick();
  intact.click();
  await tick();
  assert.equal(device(intact), intact.session.deviceId);
  intact.dispose();
  const signing = scope({ deviceKeysLost: () => true });
  await tick();
  signing.click();
  await tick();
  assert.notEqual(device(signing), signing.session.deviceId);
  assert.equal(
    signing.loginStorage.get('hash-talk:login-device'),
    signing.session.deviceId,
  );
  // Signing and sign-out finish through several asynchronous turns; a loaded
  // CI runner can need more than one (failed run 42144833255).
  await until(() => signing.requests.includes('/api/account/login'));
  assert.ok(signing.requests.includes('/api/account/login'));
  signing.changed();
  await until(() => signing.requests.includes('/api/account/logout'));
  assert.ok(signing.requests.includes('/api/account/logout'));
  await until(() => !signing.loginStorage.has('hash-talk:login-device'));
  assert.equal(signing.loginStorage.has('hash-talk:login-device'), false);
  signing.dispose();
});

await test('account change during signing invalidates login before submission', async () => {
  const signature = deferred<unknown>();
  const browser = scope({ signature: signature.promise });
  await tick();
  browser.click();
  await tick();
  browser.changed();
  signature.resolve(`0x${'a'.repeat(130)}`);
  await tick();
  assert.ok(browser.requests.includes('/api/account/challenge'));
  assert.equal(browser.requests.includes('/api/account/login'), false);
  assert.deepEqual(browser.states, []);
  browser.dispose();
});

await test('late authenticated response after a change is revoked without opening the private profile', async () => {
  const login = deferred<unknown>();
  const browser = scope({ login: login.promise });
  await tick();
  browser.click();
  await tick();
  assert.ok(browser.requests.includes('/api/account/login'));
  browser.changed();
  login.resolve(browser.session);
  await tick();
  assert.ok(browser.requests.includes('/api/account/logout'));
  assert.equal(browser.requests.includes('/api/account/profile'), false);
  assert.deepEqual(browser.states, []);
  browser.dispose();
});

await test("an account that needs two wallets signs in only after a second signature carrying the first one's ticket", async () => {
  const ticket = 'c'.repeat(64);
  const answers: unknown[] = [];
  // Each sign-in request takes the next server answer.
  const login = {
    then(resolve: (value: unknown) => void) {
      resolve(answers.shift());
    },
  } as Promise<unknown>;
  const browser = scope({ login });
  answers.push(
    {
      status: 'second-wallet',
      ticket,
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
    },
    browser.session,
  );
  await tick();
  browser.click();
  // No session yet: the user is asked for another wallet of the account.
  await until(() => /needs two wallets/u.test(browser.status.textContent));
  assert.match(browser.status.textContent, /needs two wallets/u);
  assert.equal(browser.attributes.get('data-connected'), 'false');
  assert.equal(
    Object.hasOwn(
      browser.inputs.get('/api/account/login') as Record<string, unknown>,
      'first',
    ),
    false,
  );
  browser.click();
  await until(
    () =>
      (browser.inputs.get('/api/account/login') as { first?: string }).first ===
      ticket,
  );
  await until(() => browser.attributes.get('data-connected') === 'true');
  assert.equal(browser.attributes.get('data-connected'), 'true');
  browser.dispose();
});

const approvalHash = `#configuracoes?ticket=${'a'.repeat(64)}&wallet=MetaMask&ecosystem=evm`;

await test('approval entry accepts a signature without an independent session and explains manual return', async () => {
  const signed = deferred<unknown>();
  const browser = scope({
    pathname: '/wallet.html',
    hash: approvalHash,
    handoffSign: signed.promise,
  });
  await tick();
  assert.deepEqual(browser.requests, []);
  assert.equal(browser.picker.hidden, true);
  assert.equal(browser.approve.hidden, false);
  assert.match(browser.approve.textContent, /MetaMask/u);
  assert.equal(browser.intro.hidden, false);
  assert.match(browser.diagnostic.textContent, /stage=pedido-lido/u);
  assert.equal(browser.historyWrites.length, 1);
  assert.deepEqual(Object.keys(browser.historyWrites[0] as object), [
    'xdmmeApprovalDiagnostic',
  ]);
  browser.confirmApproval();
  await tick();
  assert.deepEqual(browser.navigated, []);
  assert.deepEqual(browser.requests, [
    '/api/account/handoff-challenge',
    '/api/account/handoff-sign',
  ]);
  assert.match(browser.diagnostic.textContent, /stage=assinatura-enviada/u);
  signed.resolve({ status: 'signed' });
  await tick();
  assert.equal(browser.approve.hidden, true);
  assert.equal(browser.intro.hidden, true);
  assert.match(browser.status.textContent, /Signature confirmed/u);
  assert.deepEqual(browser.navigated, []);
  assert.deepEqual(browser.states, []);
  assert.equal(browser.storage.size, 0);
  assert.match(browser.diagnostic.textContent, /stage=retorno-manual/u);
  assert.doesNotMatch(browser.diagnostic.textContent, /a{64}|0x|https:/u);
  browser.dispose();
});

await test('request saved before URL cleanup survives reopening without a marker, renewed deadline or authentication', async () => {
  const clock = { now: Date.now() };
  const first = scope({ pathname: '/wallet.html', hash: approvalHash, clock });
  await tick();
  assert.deepEqual(first.storedBeforeHistory, [true]);
  assert.equal(first.storage.size, 1);
  const record = [...first.storage.values()][0];
  assert.ok(record);
  assert.doesNotMatch(
    record,
    /address|signature|csrf|accountId|session|secret/u,
  );
  first.dispose();
  clock.now += 60_000;
  const reopened = scope({
    pathname: '/wallet.html',
    hash: '#configuracoes',
    navigationType: 'navigate',
    storage: first.storage,
    clock,
  });
  await tick();
  assert.equal(reopened.approve.hidden, false);
  assert.match(reopened.diagnostic.textContent, /stage=pedido-restaurado/u);
  assert.deepEqual(reopened.requests, ['/api/account/approval-request']);
  assert.deepEqual(reopened.states, []);
  assert.equal([...reopened.storage.values()][0], record);
  reopened.incoming('a'.repeat(64));
  assert.equal([...reopened.storage.values()][0], record);
  reopened.confirmApproval();
  await tick();
  assert.equal(reopened.requests.includes('/api/account/login'), false);
  assert.equal(reopened.requests.includes('/api/account/handoff-sign'), true);
  assert.equal(reopened.storage.size, 0);
  reopened.dispose();
});

await test('local deadline closes the request on resume and reopen; invalid new fragment cannot recover the previous request', async () => {
  const clock = { now: Date.now() };
  const live = scope({ pathname: '/wallet.html', hash: approvalHash, clock });
  await tick();
  clock.now += 300_000;
  live.resume();
  assert.equal(live.storage.size, 0);
  assert.equal(live.approve.hidden, true);
  assert.match(live.diagnostic.textContent, /stage=pedido-expirado/u);
  live.dispose();
  const another = scope({
    pathname: '/wallet.html',
    hash: approvalHash,
    clock,
  });
  await tick();
  another.dispose();
  const invalid = scope({
    pathname: '/wallet.html',
    hash: '#configuracoes?ticket=invalid&wallet=MetaMask&ecosystem=evm',
    storage: another.storage,
    clock,
  });
  await tick();
  assert.equal(invalid.storage.size, 0);
  assert.equal(invalid.approve.hidden, true);
  assert.deepEqual(invalid.requests, []);
  invalid.dispose();
  const last = scope({ pathname: '/wallet.html', hash: approvalHash, clock });
  await tick();
  last.dispose();
  clock.now += 300_000;
  const expired = scope({
    pathname: '/wallet.html',
    storage: last.storage,
    clock,
  });
  await tick();
  assert.equal(expired.storage.size, 0);
  assert.equal(expired.approve.hidden, true);
  assert.deepEqual(expired.requests, ['/api/account/approval-request']);
  expired.dispose();
});

await test('blocked storage keeps only the received request in memory without recovery or a session', async () => {
  const browser = scope({
    pathname: '/wallet.html',
    hash: approvalHash,
    storageRejected: true,
  });
  await tick();
  assert.equal(browser.approve.hidden, false);
  assert.match(browser.diagnostic.textContent, /storage=indisponivel/u);
  browser.confirmApproval();
  await tick();
  assert.equal(browser.storage.size, 0);
  assert.equal(browser.requests.includes('/api/account/login'), false);
  assert.equal(browser.requests.includes('/api/account/handoff-sign'), true);
  browser.dispose();
});

await test('corrupt, oversized or deadline-tampered record never starts authentication', async () => {
  const clock = { now: Date.now() };
  const first = scope({ pathname: '/wallet.html', hash: approvalHash, clock });
  await tick();
  const entry = [...first.storage.entries()][0];
  assert.ok(entry);
  const [key, value] = entry;
  const record = JSON.parse(value) as Record<string, unknown>;
  first.dispose();
  const invalid = [
    '{',
    'x'.repeat(513),
    JSON.stringify({ ...record, private: 'PRIVATE' }),
    JSON.stringify({ ...record, expiresAt: clock.now + 600_000 }),
    JSON.stringify({
      ...record,
      createdAt: clock.now + 1,
      expiresAt: clock.now + 300_001,
    }),
    JSON.stringify({ ...record, request: { ticket: 'invalid' } }),
  ];
  for (const altered of invalid) {
    const browser = scope({
      pathname: '/wallet.html',
      storage: new Map([[key, altered]]),
      clock,
    });
    await tick();
    browser.confirmApproval();
    await tick();
    assert.equal(browser.storage.size, 0);
    assert.equal(browser.approve.hidden, true);
    assert.deepEqual(browser.requests, ['/api/account/approval-request']);
    assert.deepEqual(browser.states, []);
    assert.doesNotMatch(browser.diagnostic.textContent, /PRIVATE|a{64}/u);
    browser.dispose();
  }
});

await test('normal app never recovers the temporary approval-entry request', async () => {
  const first = scope({ pathname: '/wallet.html', hash: approvalHash });
  await tick();
  first.dispose();
  const normal = scope({ storage: first.storage, hash: '#configuracoes' });
  await tick();
  assert.equal(
    normal.requests.includes('/api/account/handoff-challenge'),
    false,
  );
  assert.equal(normal.requests.includes('/api/account/handoff-sign'), false);
  assert.equal(normal.picker.hidden, false);
  assert.deepEqual(normal.providerRequests, []);
  assert.deepEqual(normal.requests, [
    '/api/account/session',
    '/api/account/handoff-status',
  ]);
  assert.deepEqual(normal.states, []);
  normal.dispose();
});

await test('accepted signature for an earlier request neither deletes nor confirms a new request', async () => {
  const signed = deferred<unknown>();
  const browser = scope({
    pathname: '/wallet.html',
    hash: approvalHash,
    handoffSign: signed.promise,
  });
  await tick();
  browser.confirmApproval();
  await tick();
  assert.ok(browser.requests.includes('/api/account/handoff-sign'));
  browser.incoming();
  const replacement = [...browser.storage.values()][0];
  assert.ok(replacement?.includes('b'.repeat(64)));
  signed.resolve({ status: 'signed' });
  await tick();
  assert.equal([...browser.storage.values()][0], replacement);
  assert.doesNotMatch(browser.status.textContent, /Signature confirmed/u);
  assert.equal(browser.approve.hidden, false);
  assert.deepEqual(browser.navigated, []);
  assert.match(browser.diagnostic.textContent, /stage=pedido-lido/u);
  browser.dispose();
});

await test('approval with a missing or invalid ticket neither restores a session nor performs normal login', async () => {
  for (const hash of [
    '',
    '#configuracoes?ticket=invalid&wallet=MetaMask&ecosystem=evm',
  ]) {
    const browser = scope({ pathname: '/wallet.html', hash });
    await tick();
    browser.click();
    browser.confirmApproval();
    await tick();
    assert.deepEqual(
      browser.requests,
      hash === '' ? ['/api/account/approval-request'] : [],
    );
    assert.deepEqual(browser.states, []);
    assert.deepEqual(browser.navigated, []);
    assert.equal(browser.picker.hidden, true);
    assert.equal(browser.approve.hidden, true);
    assert.doesNotMatch(browser.status.textContent, /Signature confirmed/u);
    assert.match(browser.diagnostic.textContent, /provider=nao-avaliado/u);
    browser.dispose();
  }
});

await test('expired or invalid diagnostic marker neither proves receipt nor recovers a request', async () => {
  for (const xdmmeApprovalDiagnostic of [
    Date.now() - 1,
    Date.now() + 600_000,
    'PRIVATE',
  ]) {
    const browser = scope({
      pathname: '/wallet.html',
      hash: '#configuracoes',
      navigationType: 'reload',
      historyState: { xdmmeApprovalDiagnostic },
    });
    await tick();
    assert.doesNotMatch(
      browser.diagnostic.textContent,
      /fragmento-recebido-antes|PRIVATE/u,
    );
    assert.deepEqual(browser.requests, ['/api/account/approval-request']);
    assert.equal(browser.approve.hidden, true);
    browser.dispose();
  }
});

await test('challenge HTTP failure reports only category and stage, without signature, session or return data', async () => {
  const browser = scope({
    pathname: '/wallet.html',
    hash: approvalHash,
    challengeFailure: 403,
  });
  await tick();
  browser.confirmApproval();
  await tick();
  assert.match(browser.diagnostic.textContent, /stage=desafio-solicitado/u);
  assert.match(browser.diagnostic.textContent, /failure=HTTP-403/u);
  assert.doesNotMatch(
    browser.diagnostic.textContent,
    /Request rejected|a{64}|0x|https:/u,
  );
  assert.deepEqual(browser.requests, ['/api/account/handoff-challenge']);
  assert.equal(browser.providerRequests.includes('personal_sign'), false);
  assert.deepEqual(browser.states, []);
  assert.deepEqual(browser.navigated, []);
  assert.doesNotMatch(browser.status.textContent, /Signature confirmed/u);
  browser.dispose();
});

await test('reused page accepts a new fragment and discards a late session-restoration response', async () => {
  const restoring = deferred<Response>();
  const browser = scope({ sessionResponse: restoring.promise });
  browser.incoming();
  restoring.resolve(Response.json(browser.session));
  await tick();
  assert.deepEqual(browser.states, [null]);
  browser.confirmApproval();
  await tick();
  assert.ok(browser.requests.includes('/api/account/handoff-sign'));
  assert.equal(browser.requests.includes('/api/account/login'), false);
  assert.equal(browser.requests.includes('/api/account/profile'), false);
  assert.deepEqual(browser.inputs.get('/api/account/handoff-challenge'), {
    ticket: 'b'.repeat(64),
    address: browser.session.address,
    chainId: 1,
  });
  browser.dispose();
});

await test('diagnostics distinguish missing and invalid requests, reload after fragment and cleanup failure without exposing data', async () => {
  const cases = [
    { options: { hash: '' }, stage: 'pedido-ausente', input: 'sem-fragmento' },
    {
      options: {
        hash: '#configuracoes?ticket=PRIVATE&wallet=MetaMask&ecosystem=evm',
      },
      stage: 'pedido-invalido',
      input: 'fragmento-de-pedido',
    },
    {
      options: { hash: '#configuracoes?invalid=1&reason=parameters' },
      stage: 'pedido-invalido',
      input: 'entrada-rejeitada-parametros',
    },
    {
      options: { hash: '#configuracoes?invalid=1&reason=unavailable' },
      stage: 'pedido-invalido',
      input: 'entrada-rejeitada-pedido',
    },
    {
      options: { hash: '#configuracoes?invalid=1&reason=PRIVATE' },
      stage: 'pedido-invalido',
      input: 'entrada-rejeitada',
    },
    {
      options: {
        hash: '#configuracoes',
        navigationType: 'reload',
        historyState: {
          xdmmeApprovalDiagnostic: Date.now() + 60_000,
          private: 'PRIVATE',
        },
      },
      stage: 'pedido-ausente',
      input: 'rota-sem-pedido',
    },
    {
      options: { hash: approvalHash, historyRejected: true },
      stage: 'limpeza-url-falhou',
      input: 'fragmento-de-pedido',
    },
  ];
  for (const { options, stage, input } of cases) {
    const browser = scope({ pathname: '/wallet.html', ...options });
    await tick();
    assert.match(
      browser.diagnostic.textContent,
      new RegExp(`stage=${stage}`, 'u'),
    );
    assert.ok(browser.diagnostic.textContent.includes(`input=${input}`));
    if (input.startsWith('entrada-rejeitada')) {
      assert.doesNotMatch(
        browser.intro.textContent,
        /Request missing or lost/u,
      );
      assert.equal(browser.approve.hidden, true);
      assert.deepEqual(browser.providerRequests, []);
    }
    assert.doesNotMatch(
      browser.diagnostic.textContent,
      /PRIVATE|ticket=|0x|https:|a{64}/u,
    );
    assert.deepEqual(
      browser.requests,
      options.hash === '' || options.hash === '#configuracoes'
        ? ['/api/account/approval-request']
        : [],
    );
    assert.doesNotMatch(browser.status.textContent, /Signature confirmed/u);
    if (options.navigationType === 'reload') {
      assert.match(browser.diagnostic.textContent, /navigation=reload/u);
      assert.match(
        browser.diagnostic.textContent,
        /history=fragmento-recebido-antes/u,
      );
    }
    browser.dispose();
  }
});

await test('new request during a challenge discards the old response without a signature prompt or browser return', async () => {
  const challenge = deferred<unknown>();
  const browser = scope({
    pathname: '/wallet.html',
    hash: approvalHash,
    challenge: challenge.promise,
  });
  await tick();
  browser.confirmApproval();
  await tick();
  browser.incoming();
  challenge.resolve({ id: randomUUID(), message: 'old challenge' });
  await tick();
  assert.equal(browser.requests.includes('/api/account/handoff-sign'), false);
  assert.equal(browser.providerRequests.includes('personal_sign'), false);
  assert.deepEqual(browser.navigated, []);
  assert.deepEqual(browser.states, [null]);
  assert.match(browser.diagnostic.textContent, /arrival=novo-fragmento/u);
  assert.match(browser.diagnostic.textContent, /stage=pedido-lido/u);
  assert.match(browser.diagnostic.textContent, /failure=nao/u);
  browser.dispose();
});

function approvalDocumentPayload(ecosystem = 'evm', remaining = 60_000) {
  const now = Date.now();
  return JSON.stringify({
    request: { ticket: 'a'.repeat(64), wallet: 'Backpack', ecosystem },
    serverTime: new Date(now).toISOString(),
    expiresAt: new Date(now + remaining).toISOString(),
  });
}

await test('final document preserves the request without URL changes, session storage or automatic connection', async () => {
  for (const ecosystem of ['evm', 'solana']) {
    const browser = scope({
      pathname: '/wallet-approval',
      approvalDocument: approvalDocumentPayload(ecosystem),
      historyRejected: true,
      storageRejected: true,
    });
    await tick();
    assert.equal(browser.documentRemoved(), true);
    assert.deepEqual(browser.historyWrites, []);
    assert.deepEqual(browser.requests, []);
    assert.deepEqual(browser.providerRequests, []);
    assert.deepEqual(browser.states, []);
    assert.equal(browser.approve.hidden, false);
    assert.match(
      browser.diagnostic.textContent,
      /input=entrada-documento.*stage=pedido-lido/u,
    );
    if (ecosystem === 'evm') {
      browser.confirmApproval();
      await tick();
      assert.deepEqual(browser.requests, [
        '/api/account/handoff-challenge',
        '/api/account/handoff-sign',
      ]);
      assert.deepEqual(browser.historyWrites, []);
      assert.deepEqual(browser.states, []);
      assert.match(browser.status.textContent, /Signature confirmed/u);
    }
    browser.dispose();
  }
});

await test('final document with a missing or rejected cookie neither restores the previous request nor calls the provider', async () => {
  const previous = scope({ pathname: '/wallet.html', hash: approvalHash });
  await tick();
  previous.dispose();
  for (const reason of ['parameters', 'unavailable', 'missing']) {
    const browser = scope({
      pathname: '/wallet-approval',
      approvalDocument: 'null',
      approvalRejection: reason,
      storage: new Map(previous.storage),
    });
    await tick();
    assert.equal(browser.approve.hidden, true);
    assert.equal(browser.storage.size, 0);
    assert.deepEqual(browser.historyWrites, []);
    assert.deepEqual(browser.requests, []);
    assert.deepEqual(browser.providerRequests, []);
    assert.match(browser.diagnostic.textContent, /stage=pedido-invalido/u);
    if (reason === 'missing')
      assert.match(browser.diagnostic.textContent, /input=entrada-sem-cookie/u);
    browser.dispose();
  }
});

await test('document delivers Backpack EVM/Solana without a fragment or cookie and removes the ticket before any RPC', async () => {
  for (const ecosystem of ['evm', 'solana']) {
    const browser = scope({
      pathname: `/wallet-entry/${'a'.repeat(64)}/${ecosystem}/Backpack`,
      approvalDocument: approvalDocumentPayload(ecosystem),
      approvalResponse: Promise.resolve(cookieApprovalResponse()),
    });
    await tick();
    assert.deepEqual(browser.requests, []);
    assert.deepEqual(browser.providerRequests, []);
    assert.deepEqual(browser.states, []);
    assert.equal(browser.documentRemoved(), true);
    assert.deepEqual(browser.storedBeforeHistory, [true]);
    assert.equal(browser.storage.size, 1);
    assert.match(browser.diagnostic.textContent, /input=entrada-documento/u);
    assert.match(browser.diagnostic.textContent, /stage=pedido-lido/u);
    assert.doesNotMatch(browser.diagnostic.textContent, /a{64}|0x|https:/u);
    if (ecosystem === 'evm') {
      assert.equal(browser.approve.hidden, false);
      browser.confirmApproval();
      await tick();
      assert.deepEqual(browser.requests, [
        '/api/account/handoff-challenge',
        '/api/account/handoff-sign',
      ]);
      assert.equal(
        (
          browser.inputs.get('/api/account/handoff-challenge') as {
            ticket: string;
          }
        ).ticket,
        'a'.repeat(64),
      );
      assert.deepEqual(browser.states, []);
      assert.equal(browser.storage.size, 0);
      assert.match(browser.status.textContent, /Signature confirmed/u);
      browser.incoming('b'.repeat(64));
      await tick();
      assert.match(browser.diagnostic.textContent, /arrival=novo-fragmento/u);
      assert.match(browser.diagnostic.textContent, /stage=pedido-lido/u);
      assert.match(browser.intro.textContent, /MetaMask/u);
    }
    browser.dispose();
  }
});

await test('missing, invalid or expired document never recovers an old request or cookie and never connects', async () => {
  const previous = scope({ pathname: '/wallet.html', hash: approvalHash });
  await tick();
  previous.dispose();
  for (const payload of [
    undefined,
    'null',
    'bad',
    'x'.repeat(1025),
    approvalDocumentPayload('evm', 0),
    approvalDocumentPayload().replace('Backpack', 'MetaMask'),
  ]) {
    const browser = scope({
      pathname: '/wallet-entry',
      storage: new Map(previous.storage),
      approvalResponse: Promise.resolve(cookieApprovalResponse()),
      ...(payload === undefined ? {} : { approvalDocument: payload }),
    });
    await tick();
    assert.equal(browser.approve.hidden, true);
    assert.equal(browser.storage.size, 0);
    assert.deepEqual(browser.requests, []);
    assert.deepEqual(browser.providerRequests, []);
    assert.deepEqual(browser.states, []);
    assert.match(browser.diagnostic.textContent, /stage=pedido-invalido/u);
    browser.dispose();
  }
});

await test('document rejection arrives without a redirect or fragment and neither recovers a request nor connects', async () => {
  for (const [reason, category] of [
    ['parameters', 'entrada-rejeitada-parametros'],
    ['unavailable', 'entrada-rejeitada-pedido'],
  ] as const) {
    const browser = scope({
      pathname: `/wallet-entry/${'a'.repeat(64)}/evm/Backpack`,
      approvalDocument: 'null',
      approvalRejection: reason,
    });
    await tick();
    assert.equal(browser.approve.hidden, true);
    assert.equal(browser.storage.size, 0);
    assert.deepEqual(browser.requests, []);
    assert.deepEqual(browser.providerRequests, []);
    assert.ok(browser.diagnostic.textContent.includes(`input=${category}`));
    assert.match(
      browser.diagnostic.textContent,
      /stage=pedido-invalido.*protocol=doc-3/u,
    );
    assert.doesNotMatch(
      browser.diagnostic.textContent,
      /a{64}|ticket=|https:/u,
    );
    assert.equal(browser.documentRemoved(), true);
    browser.dispose();
  }
});

function cookieApprovalResponse(ticket = 'b'.repeat(64), remaining = 60_000) {
  const now = Date.now();
  return Response.json({
    request: { ticket, wallet: 'MetaMask', ecosystem: 'evm' },
    serverTime: new Date(now).toISOString(),
    expiresAt: new Date(now + remaining).toISOString(),
  });
}

await test('clean URL recovers the request through the cookie without new storage, session or automatic signing', async () => {
  const browser = scope({
    pathname: '/wallet.html',
    hash: '#configuracoes',
    approvalResponse: Promise.resolve(cookieApprovalResponse()),
  });
  await tick();
  assert.deepEqual(browser.requests, ['/api/account/approval-request']);
  assert.equal(browser.storage.size, 0);
  assert.equal(browser.approve.hidden, false);
  assert.match(browser.diagnostic.textContent, /stage=pedido-cookie-recebido/u);
  assert.deepEqual(browser.providerRequests, []);
  browser.confirmApproval();
  await tick();
  assert.equal(
    (browser.inputs.get('/api/account/handoff-challenge') as { ticket: string })
      .ticket,
    'b'.repeat(64),
  );
  assert.equal(browser.requests.includes('/api/account/login'), false);
  assert.equal(browser.requests.includes('/api/account/session'), false);
  assert.deepEqual(browser.states, []);
  assert.match(browser.status.textContent, /Signature confirmed/u);
  browser.dispose();
});

await test('cookie recovery replaces the old record; cancellation cannot recover an obsolete request', async () => {
  const first = scope({ pathname: '/wallet.html', hash: approvalHash });
  await tick();
  first.dispose();
  const stored = first.storage;
  const fresh = scope({
    pathname: '/wallet.html',
    hash: '#configuracoes',
    storage: stored,
    approvalResponse: Promise.resolve(cookieApprovalResponse()),
  });
  await tick();
  assert.equal(stored.size, 0);
  fresh.confirmApproval();
  await tick();
  assert.equal(
    (fresh.inputs.get('/api/account/handoff-challenge') as { ticket: string })
      .ticket,
    'b'.repeat(64),
  );
  fresh.dispose();
  const failed = scope({
    pathname: '/wallet.html',
    hash: '#configuracoes',
    approvalResponse: Promise.resolve(
      Response.json({ error: 'Request expired.' }, { status: 401 }),
    ),
  });
  await tick();
  assert.equal(failed.approve.hidden, true);
  assert.deepEqual(failed.providerRequests, []);
  assert.match(failed.diagnostic.textContent, /failure=HTTP-401/u);
  failed.dispose();
});

await test('late cookie response neither replaces a new fragment nor revives a closed screen', async () => {
  for (const action of ['replace', 'dispose']) {
    const response = deferred<Response>();
    const browser = scope({
      pathname: '/wallet.html',
      hash: '#configuracoes',
      approvalResponse: response.promise,
    });
    if (action === 'replace') browser.incoming('c'.repeat(64));
    else browser.dispose();
    response.resolve(cookieApprovalResponse());
    await tick();
    assert.deepEqual(browser.providerRequests, []);
    if (action === 'replace') {
      browser.confirmApproval();
      await tick();
      assert.equal(
        (
          browser.inputs.get('/api/account/handoff-challenge') as {
            ticket: string;
          }
        ).ticket,
        'c'.repeat(64),
      );
      browser.dispose();
    }
  }
});

await test('invalid cookie deadline blocks approval; suspended local expiration is checked on focus', async () => {
  for (const remaining of [-1, 300_001]) {
    const browser = scope({
      pathname: '/wallet.html',
      approvalResponse: Promise.resolve(
        cookieApprovalResponse('b'.repeat(64), remaining),
      ),
    });
    await tick();
    assert.equal(browser.approve.hidden, true);
    assert.deepEqual(browser.providerRequests, []);
    browser.dispose();
  }
  const clock = { now: Date.now() };
  const browser = scope({
    pathname: '/wallet.html',
    clock,
    approvalResponse: Promise.resolve(
      cookieApprovalResponse('b'.repeat(64), 60_000),
    ),
  });
  await tick();
  clock.now += 60_001;
  browser.resume();
  await tick();
  assert.equal(browser.approve.hidden, true);
  assert.match(browser.diagnostic.textContent, /stage=pedido-expirado/u);
  browser.dispose();
});

await test('accepted signature shows only manual return guidance, including an earlier Chrome request', async () => {
  const now = Date.now();
  const signed = deferred<unknown>();
  const response = Response.json({
    request: {
      ticket: 'a'.repeat(64),
      wallet: 'MetaMask',
      ecosystem: 'evm',
      returnBrowser: 'chrome',
    },
    serverTime: new Date(now).toISOString(),
    expiresAt: new Date(now + 60_000).toISOString(),
  });
  const browser = scope({
    pathname: '/wallet.html',
    hash: '#configuracoes',
    approvalResponse: Promise.resolve(response),
    handoffSign: signed.promise,
  });
  await tick();
  assert.deepEqual(browser.navigated, []);
  assert.doesNotMatch(browser.view.innerHTML, /data-wallet-back/u);
  assert.equal(browser.intro.hidden, false);
  assert.equal(browser.manual.hidden, false);
  assert.equal(browser.purpose.hidden, false);
  assert.equal(browser.diagnosticsPanel.hidden, false);
  browser.confirmApproval();
  await tick();
  assert.deepEqual(browser.navigated, []);
  assert.doesNotMatch(browser.status.textContent, /Signature confirmed/u);
  signed.resolve({ status: 'signed' });
  await tick();
  assert.equal(browser.intro.hidden, true);
  assert.equal(browser.manual.hidden, true);
  assert.equal(browser.purpose.hidden, true);
  assert.equal(browser.diagnosticsPanel.hidden, true);
  assert.equal(browser.approve.hidden, true);
  assert.equal(
    browser.status.textContent,
    'Signature confirmed. Close MetaMask and return to the browser where you started signing in to confirm the address.',
  );
  assert.deepEqual(browser.navigated, []);
  browser.resume();
  await tick();
  assert.deepEqual(browser.navigated, []);
  assert.equal(browser.requests.includes('/api/account/login'), false);
  assert.deepEqual(browser.states, []);
  browser.dispose();
});

await test(
  'mobile entry signs login and private proof in the same wallet without a session or second navigation',
  { timeout: 10000 },
  async () => {
    const signer = new Wallet(`0x${'1'.padStart(64, '0')}`);
    const identity = await createIdentity(randomUUID(), 'Navegador original');
    const receiver = {
      receiver: identity.public.wrapping,
      nonce: 'f'.repeat(64),
      wallet: 'MetaMask' as const,
    };
    const ticket = await openingTicket(receiver);
    const config = createWalletRecovery(
      {
        accountId: randomUUID(),
        ecosystem: 'evm',
        address: signer.address.toLowerCase(),
        deviceId: randomUUID(),
        csrf: 'c'.repeat(64),
        expiresAt: new Date(Date.now() + 300000).toISOString(),
        name: '',
        profileRevision: 0,
        deviceState: 'pending',
        historyAuthorized: false,
        walletConfirmed: true,
      },
      'https://0xdmme.app',
    );
    const transfer = {
      version: 1 as const,
      ticket,
      wallet: receiver.wallet,
      receiver: receiver.receiver,
      config,
      count: 2 as const,
    };
    const submitted = deferred<unknown>();
    const browser = scope({
      pathname: '/wallet.html',
      hash: `#configuracoes?ticket=${ticket}&wallet=MetaMask&ecosystem=evm`,
      walletSigner: signer,
      handoffSign: Promise.resolve({
        status: 'signed',
        opening: { transfer, nonce: receiver.nonce },
      }),
      handoffSubmit: (input) => submitted.resolve(input),
    });
    await tick();
    browser.confirmApproval();
    const packet = (await submitted.promise) as { envelope: unknown };
    await tick();
    const opened = (await openFrom(
      identity.wrapping,
      sealedSecret(packet.envelope),
      transferContext(transfer),
    )) as { signatures: string[] };
    const expected = await signer.signMessage(recoveryMessage(config));
    assert.deepEqual(opened.signatures, [expected, expected]);
    assert.equal(
      JSON.stringify(browser.inputs.get('/api/account/handoff-sign')).includes(
        expected,
      ),
      false,
    );
    assert.equal(
      browser.providerRequests.filter((method) => method === 'personal_sign')
        .length,
      3,
    );
    assert.equal(browser.requests.includes('/api/account/login'), false);
    assert.equal(browser.navigated.length, 0);
    assert.match(browser.status.textContent, /Signature confirmed/u);
    browser.dispose();
  },
);

await test('private name and preference drafts survive account remount and block automatic profile refresh', async () => {
  const key = await crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
  const browser = scope({ privateKey: () => Promise.resolve(key) });
  await tick();
  browser.responses.set('/api/account/profile', () =>
    Promise.resolve(Response.json(null)),
  );
  await browser.account.acceptLinkedSession(browser.session);
  // Privacy choices are drafted in their own category (17/11/2026).
  const online = Object.assign(new EventTarget(), {
    checked: false,
    disabled: false,
  });
  const privacyNodes = new Map<string, unknown>([
    ['form', new EventTarget()],
    ['input[name="online"]', online],
    [
      'input[name="readReceipts"]',
      Object.assign(new EventTarget(), { checked: false, disabled: false }),
    ],
    ['[data-privacy-save]', { hidden: true }],
    ['[data-privacy-status]', { textContent: '' }],
  ]);
  browser.account.mountPrivacy({
    innerHTML: '',
    querySelector: (selector: string) => privacyNodes.get(selector) ?? null,
    querySelectorAll: () => [],
  } as unknown as HTMLElement);
  browser.nameInput.value = 'Unconfirmed private name';
  browser.nameForm.dispatchEvent(new Event('input'));
  online.checked = true;
  online.dispatchEvent(new Event('change'));
  assert.equal(browser.account.canActivate(), false);
  const before = browser.requests.length;
  await browser.account.refreshPrivate();
  assert.equal(browser.requests.length, before);
  browser.nameInput.value = '';
  online.checked = false;
  browser.account.mount(browser.view as unknown as HTMLElement);
  assert.equal(browser.nameInput.value, 'Unconfirmed private name');
  assert.equal(online.checked, true);
  assert.equal(browser.account.privacyPreferences()?.online, false);
  browser.dispose();
});

await test('private profile photos retain their local URL across remount and release it on session replacement', async () => {
  const key = await crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
  const browser = scope({ privateKey: () => Promise.resolve(key) });
  await tick();
  const profile = emptyProfile();
  profile.photo = {
    type: 'image/png',
    bytes: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
  };
  const envelope = await sealProfile({
    profile,
    key,
    accountId: browser.session.accountId,
    revision: 1,
  });
  browser.responses.set('/api/account/profile', () =>
    Promise.resolve(Response.json(envelope)),
  );
  await browser.account.acceptLinkedSession(browser.session);
  assert.equal(browser.photoUrls.length, 1);
  browser.account.mount(browser.view as unknown as HTMLElement);
  assert.equal(browser.photoUrls.length, 1);
  assert.deepEqual(browser.revokedPhotos, []);
  browser.responses.set('/api/account/profile', () =>
    Promise.resolve(Response.json(null)),
  );
  await browser.account.acceptLinkedSession({
    ...browser.session,
    accountId: randomUUID(),
    csrf: 'd'.repeat(64),
  });
  assert.deepEqual(browser.revokedPhotos, browser.photoUrls);
  browser.dispose();
});

await test('a private save completed after session replacement cannot publish the old preferences or revision', async () => {
  const key = await crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
  const started = deferred<void>(),
    finished = deferred<void>();
  const browser = scope({
    privateKey: () => Promise.resolve(key),
    saveProfile: async () => {
      started.resolve();
      await finished.promise;
    },
  });
  await tick();
  browser.responses.set('/api/account/profile', () =>
    Promise.resolve(Response.json(null)),
  );
  await browser.account.acceptLinkedSession(browser.session);
  const saving = browser.account.savePrivacy({ online: true });
  await started.promise;
  const next = {
    ...browser.session,
    accountId: randomUUID(),
    csrf: 'd'.repeat(64),
  };
  await browser.account.acceptLinkedSession(next);
  finished.resolve();
  await saving;
  assert.equal(browser.account.privacyPreferences()?.online, false);
  assert.equal(browser.account.sharedProfile()?.revision, 0);
  assert.equal(
    (browser.states.at(-1) as typeof next).accountId,
    next.accountId,
  );
  browser.dispose();
});

await test('wallet discovery repaints the active chooser without prompting and stops after final departure', async () => {
  const browser = scope({});
  await tick();
  const before = browser.renderCount;
  browser.announceWallet();
  assert.ok(browser.renderCount > before);
  assert.deepEqual(browser.providerRequests, []);
  browser.dispose();
  const after = browser.renderCount;
  browser.announceWallet();
  assert.equal(browser.renderCount, after);
  assert.deepEqual(browser.providerRequests, []);
});
