import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';
import type { AccountSession } from '../src/shared/account/index.ts';
import { MessageReadiness } from '../src/client/message-live/index.ts';

// Exercise the real entry point, routing and panels against the IDs in each
// authored document. Feature controllers have their own behavioral tests.
const featureExports: Record<string, string[]> = {
  connectivity: [
    'startConnectivity',
    'networkAvailable',
    'networkOnlineEvent',
    'networkOfflineEvent',
  ],
  language: ['startLanguage', 'mountLanguageSettings', 'applyLanguage'],
  'public-search': ['mountPublicSearch', 'startHeaderSearch'],
  'public-traffic': ['startPublicTraffic'],
  'pull-refresh': ['startPullRefresh'],
  'phone-back': ['startPhoneBack'],
  appearance: ['startAppearance', 'paintAvatar'],
  pwa: ['startPwa'],
  account: ['startAccount', 'signInStarted'],
  welcome: ['Welcome'],
  devices: ['startDevices', 'startEnrollmentEntry', 'mountEnrollmentLogin'],
  'openmls-recovery': ['startOpenMlsRecovery', 'mountOpenMlsRecovery'],
  'openmls-pilot': [
    'pageProtection',
    'protectionIncluded',
    'rememberProtection',
  ],
  'message-live': ['MessageReadiness'],
  backups: ['startBackups'],
  'vault-ui': ['startVault'],
  messages: ['startMessages'],
  status: ['startStatus'],
  representatives: ['startRepresentatives'],
  'account-wallets': ['startAccountWallets'],
  'device-labels': ['startDeviceLabels'],
  'settings-ui': ['settingGroup', 'settingsGlyph', 'bindSettingTips'],
  'menu-icons': ['menuIconMarkup'],
  contacts: ['bindContactShortcuts', 'startContacts'],
  'voice-playback': ['VoicePlayback'],
  calls: ['CallLog', 'startCalls'],
  communities: ['startCommunities', 'startCommunitiesTab', 'startRankingSide'],
  'public-profile': ['startPublicProfile'],
  activity: ['startActivity', 'publicActivityReader'],
  'external-media': ['ExternalMediaConsent'],
  'file-drop': ['keepPageOnStrayDrop'],
  'transient-menu': ['startTransientMenus'],
  scrollbars: ['startScrollbarFade'],
  'margin-scroll': ['startMarginScroll'],
  'focus-modality': ['startFocusModality'],
  'phone-viewport': ['startPhoneViewport'],
  'app-information': ['appInformationMarkup'],
  'account-settings': ['AccountSettingsController'],
  daily: ['Daily'],
  stickers: ['setStickerPrivacy'],
  'account-stickers': ['startAccountStickers'],
  'notification-sound': ['applySoundPreference', 'storedSoundPreference'],
};
const bundle = await build({
  entryPoints: ['src/client/app/index.ts'],
  bundle: true,
  write: false,
  platform: 'browser',
  format: 'iife',
  plugins: [
    {
      name: 'feature-controllers',
      setup(builder) {
        builder.onResolve({ filter: /^\.\/openmls-recovery\.ts$/ }, () => ({
          path: 'openmls-recovery',
          namespace: 'fixture',
        }));
        builder.onResolve({ filter: /^\.\.\/[^/]+\/index\.ts$/ }, ({ path }) =>
          [
            '../app-navigation/index.ts',
            '../application-origin/index.ts',
            '../sign-in/index.ts',
            '../story-availability/index.ts',
          ].includes(path)
            ? undefined
            : {
                path: path.split('/')[1] ?? '',
                namespace: 'fixture',
              },
        );
        builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path }) => {
          const names = featureExports[path];
          if (!names) throw new Error(`Fixture ausente: ${path}`);
          return {
            contents: names
              .map((name) => `export const ${name} = fixture.${name};`)
              .join('\n'),
            loader: 'js',
          };
        });
      },
    },
  ],
});
const source = bundle.outputFiles[0]?.text ?? '';
if (!source) throw new Error('Build de teste ausente.');

class Node extends EventTarget {
  dataset: Record<string, string> = {};
  className = '';
  innerHTML = '';
  textContent = '';
  children: Node[] = [];
  get lastElementChild(): Node {
    return new Node();
  }
  querySelector(): null {
    return null;
  }
  querySelectorAll(): Node[] {
    return [];
  }
  setAttribute(): void {}
  after(): void {}
  prepend(node: Node): void {
    this.children.unshift(node);
  }
  append(...nodes: Node[]): void {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes: Node[]): void {
    this.children = nodes;
  }
}

async function page(
  approval: boolean,
  userAgent: string,
  hash = '#conversas',
  authorized = false,
) {
  const html = await readFile(
    `src/client/app/${approval ? 'wallet' : 'index'}.html`,
    'utf8',
  );
  const nodes = new Map(
    [...html.matchAll(/\bid="([^"]+)"/gu)].map((match) => [
      match[1],
      new Node(),
    ]),
  );
  const document = Object.assign(new Node(), {
    title: '',
    getElementById: (id: string) => nodes.get(id) ?? null,
    createElement: () => new Node(),
  });
  const mounted: Node[] = [];
  const enrollments: Node[] = [];
  const modes: (string | undefined)[] = [];
  let pwaStarts = 0;
  const readied: string[] = [];
  const promises: boolean[] = [];
  let directorySettled: (session: AccountSession | null) => void = () => {};
  let changed: (session: AccountSession | null) => void = () => {};
  let signedOut: (answered: boolean) => void = () => {};
  const feature = {
    sync: {},
    setSession: () => {},
    reset: () => {},
    leave: () => {},
    pause: () => {},
    resume: () => {},
    viewChanged: () => {},
    closeContact: () => {},
    dmEvent: () => {},
    forgetReturn: () => {},
    mount: () => {},
    mountEditor: () => {},
    mountMeter: () => {},
    useLabels: () => {},
    ready: () => {},
    authorized: () => authorized,
    activeAuthors: () => Promise.resolve(new Set<string>()),
    statusesChanged: () => {},
  };
  const fixture: Record<string, unknown> = {};
  for (const names of Object.values(featureExports))
    for (const name of names) fixture[name] = () => feature;
  for (const name of [
    'startPublicProfile',
    'startCommunities',
    'startContacts',
    'startActivity',
    'startStatus',
    'startVault',
    'startCalls',
  ])
    fixture[name] = () => ({
      ...feature,
      ready: () => readied.push(name),
      sessionReady: () => readied.push(name),
    });
  Object.assign(fixture, {
    publicActivityReader: () => () => Promise.resolve(null),
    networkAvailable: () => true,
    networkOnlineEvent: '0xdmme-network-online',
    networkOfflineEvent: '0xdmme-network-offline',
    mountEnrollmentLogin: (node: Node) => enrollments.push(node),
    startAccount: (options: {
      changed: typeof changed;
      signedOut: typeof signedOut;
    }) => {
      changed = options.changed;
      signedOut = options.signedOut;
      return {
        approvalPage: approval,
        approving: () => approval,
        mount: (node: Node, mode?: string) => {
          mounted.push(node);
          modes.push(mode);
        },
      };
    },
    startPwa: () => {
      pwaStarts++;
      return { render: () => {} };
    },
    pageProtection: () => false,
    protectionIncluded: () => true,
    rememberProtection: () => true,
    startOpenMlsRecovery: () => undefined,
    mountOpenMlsRecovery: () => {},
    MessageReadiness,
    startMessages: (
      _access: unknown,
      _sync: unknown,
      options: { directorySettled?: typeof directorySettled },
    ) => {
      directorySettled = options.directorySettled ?? (() => {});
      return { ...feature, ready: () => readied.push('startMessages') };
    },
    signInStarted: () => false,
    Welcome: class {
      shown = false;
      constructor(options: { protectedMessaging: boolean }) {
        promises.push(options.protectedMessaging);
      }
      routed(): void {}
      sessionChanged(): void {}
      sessionRead(): void {}
      mount(): void {}
    },
    VoicePlayback: class {},
    keepPageOnStrayDrop: () => {},
    startPublicTraffic: () => {},
    startPullRefresh: () => () => {},
    bindContactShortcuts: () => {},
    ExternalMediaConsent: class {
      setSession(): void {}
      storageChanged(): void {}
    },
    CallLog: class {
      reset(): void {}
    },
    AccountSettingsController: class {
      setSession(): void {}
      ready(): void {}
    },
    Daily: class {},
  });
  const location = {
    hash: approval ? '#configuracoes' : hash,
    pathname: '/',
    search: '',
  };
  const setAddress = (
    _state: unknown,
    _unused: string,
    value: string,
  ): void => {
    const url = new URL(value, 'http://local.invalid');
    Object.assign(location, {
      hash: url.hash,
      pathname: url.pathname,
      search: url.search,
    });
  };
  Object.assign(document, { documentElement: new Node() });
  runInNewContext(source, {
    fixture,
    document,
    window: new EventTarget(),
    navigator: { onLine: true, userAgent },
    location,
    history: { replaceState: setAddress, pushState: setAddress },
    MutationObserver: class {
      observe(): void {}
    },
    HTMLAnchorElement: class extends Node {},
    Element: Node,
    Event,
    queueMicrotask,
    setTimeout,
    clearTimeout,
    matchMedia: () => Object.assign(new EventTarget(), { matches: !approval }),
    localStorage: { getItem: () => null, setItem: () => {} },
    URLSearchParams,
    HTMLElement: Node,
  });
  return {
    nodes,
    mounted,
    enrollments,
    modes,
    document,
    pwaStarts,
    changed,
    signedOut,
    location,
    readied,
    promises,
    directorySettled,
  };
}

await test('authorized mobile boot starts the directory and calls before optional startup reads', async () => {
  const view = await page(false, 'Android', '#chats', true);
  view.readied.length = 0;
  const session = {
    accountId: 'synthetic-account',
    deviceId: 'synthetic-device',
    csrf: 'synthetic',
    name: 'Synthetic',
  } as AccountSession;
  view.changed(session);
  view.changed({ ...session });
  assert.equal(
    view.readied.filter((value) => value === 'startMessages').length,
    1,
  );
  assert.ok(view.readied.includes('startCalls'));
  assert.ok(!view.readied.includes('startActivity'));
  assert.ok(!view.readied.includes('startPublicProfile'));
  view.directorySettled(session);
  assert.ok(view.readied.includes('startActivity'));
  assert.ok(view.readied.includes('startPublicProfile'));
  assert.ok(view.readied.includes('startCommunities'));
});

for (const route of ['#communities', '#contacts'])
  await test(`${route} keeps its foreground startup independent of the private directory`, async () => {
    const view = await page(false, 'Android', route, true);
    view.readied.length = 0;
    view.changed({
      accountId: 'synthetic-account',
      deviceId: 'synthetic-device',
      csrf: 'synthetic',
    } as AccountSession);
    assert.ok(view.readied.includes('startCommunities'));
    assert.ok(view.readied.includes('startContacts'));
    assert.ok(view.readied.includes('startCalls'));
  });

await test('wallet document initializes confirmation on Android and iPhone without app panels', async () => {
  for (const agent of ['Android', 'iPhone']) {
    const view = await page(true, agent);
    assert.equal(view.nodes.has('app-shell'), false);
    assert.equal(view.nodes.has('feed-body'), false);
    assert.equal(view.nodes.has('public-directory'), false);
    assert.equal(view.mounted.length, 1);
    assert.equal(view.nodes.get('page-content')?.children[0], view.mounted[0]);
    assert.equal(view.document.title, 'Confirm signature · 0xDMme');
    assert.equal(view.pwaStarts, 0);
    assert.equal(view.enrollments.length, 0);
    view.changed(null);
    assert.match(
      view.nodes.get('connection')?.textContent ?? '',
      /Connection available/u,
    );
  }
});

await test('full app preserves panels and desktop PWA initialization', async () => {
  const view = await page(false, 'Macintosh');
  assert.equal(view.nodes.get('app-shell')?.dataset['page'], 'conversas');
  assert.equal(view.nodes.get('app-shell')?.dataset['layout'], 'all');
  assert.equal(view.nodes.get('app-shell')?.dataset['contactScope'], 'private');
  assert.equal(view.mounted.length, 1);
  // Signing in, by wallet or device code, happens in the sign-in window.
  assert.equal(view.enrollments.length, 0);
  assert.equal(view.pwaStarts, 1);
  view.changed(null);
  assert.match(
    view.nodes.get('connection')?.textContent ?? '',
    /Connection available/u,
  );
});

await test('a build with the protection announces it to visitors before any account opens', async () => {
  const view = await page(false, 'Macintosh');
  assert.deepEqual(view.promises, [true]);
});

await test('mobile Profile mounts settings only after login and removes them on logout', async () => {
  const view = await page(false, 'Android', '#perfil');
  const content = view.nodes.get('page-content')!;
  assert.equal(content.innerHTML, '');
  assert.equal(view.modes.at(-1), 'login');
  view.changed({
    accountId: crypto.randomUUID(),
    deviceId: crypto.randomUUID(),
    csrf: 'synthetic',
    ecosystem: 'evm',
    address: '0x' + '1'.repeat(40),
    name: 'Sintético',
    deviceState: 'pending',
    historyAuthorized: false,
    expiresAt: '2027-01-01T00:00:00.000Z',
    profileRevision: 0,
  });
  assert.match(content.innerHTML, /profile-settings/u);
  assert.equal(view.modes.at(-1), 'settings');
  view.changed(null);
  assert.doesNotMatch(content.innerHTML, /profile-settings/u);
  assert.equal(view.modes.at(-1), 'login');
});

await test('a visitor who opens the settings address lands on the home page once the server answers', async () => {
  const view = await page(false, 'Macintosh', '#settings');
  // Without an answer nobody is known to be signed out.
  view.signedOut(false);
  assert.equal(view.nodes.get('app-shell')?.dataset['page'], 'perfil');
  view.signedOut(true);
  assert.equal(view.nodes.get('app-shell')?.dataset['page'], 'conversas');
  assert.match(view.location.pathname, /^\/split/u);
});
