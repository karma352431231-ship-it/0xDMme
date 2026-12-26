import { startAccountStickers } from '../account-stickers/index.ts';
import {
  startConnectivity,
  networkAvailable,
  networkOnlineEvent,
  networkOfflineEvent,
} from '../connectivity/index.ts';
import { installedApplication } from '../application-origin/index.ts';
import { communityProfileAddress } from './community-profile-route.ts';
import { startPullRefresh } from '../pull-refresh/index.ts';
import { startPhoneBack } from '../phone-back/index.ts';
import {
  appAddress,
  navigateApp,
  startAppNavigation,
} from '../app-navigation/index.ts';
import { t, currentLanguage } from '../../shared/i18n/index.ts';
import {
  canonicalAppHash,
  appHref,
  routeParams,
} from '../../shared/app-routes/index.ts';
import {
  mountPublicSearch,
  startHeaderSearch,
} from '../public-search/index.ts';
import { startGroupEntrypoints } from './group-entrypoints.ts';
import { startAppearance } from '../appearance/index.ts';
import { startPwa } from '../pwa/index.ts';
import { updateBlockReason } from './update-readiness.ts';
import { keepPageOnStrayDrop } from '../file-drop/index.ts';
import { startTransientMenus } from '../transient-menu/index.ts';
import { startScrollbarFade } from '../scrollbars/index.ts';
import { startMarginScroll } from '../margin-scroll/index.ts';
import { startPhoneViewport } from '../phone-viewport/index.ts';
import { signInStarted, startAccount } from '../account/index.ts';
import {
  startDevices,
  startEnrollmentEntry,
  mountEnrollmentLogin,
} from '../devices/index.ts';
import { MessageReadiness } from '../message-live/index.ts';
import { startBackups } from '../backups/index.ts';
import { startVault } from '../vault-ui/index.ts';
import { startDeviceLabels } from '../device-labels/index.ts';
import { bindSettingTips } from '../settings-ui/index.ts';
import { startMessages } from '../messages/index.ts';
import { startStatus } from '../status/index.ts';
import { startRepresentatives } from '../representatives/index.ts';
import { startAccountWallets } from '../account-wallets/index.ts';
import { bindContactShortcuts, startContacts } from '../contacts/index.ts';
import { VoicePlayback } from '../voice-playback/index.ts';
import { CallLog, startCalls } from '../calls/index.ts';
import {
  startCommunities,
  startCommunitiesTab,
  startRankingSide,
} from '../communities/index.ts';
import { startRightColumn } from './right-column.ts';
import { startPublicProfile } from '../public-profile/index.ts';
import type { AccountSession } from '../../shared/account/index.ts';
import type { AddressBookEntry } from '../../shared/contacts/index.ts';
import {
  bindSettingsSections,
  openSettingsSection,
  pages,
  pageKey,
  pageContent,
  profileSessionChanged,
  requestedSettingsSection,
  startSettingsCategories,
} from './pages.ts';
import { startPanels } from './panels.ts';
import { plainWorkspace } from './panel-route.ts';
import { SignInWindow } from '../sign-in/index.ts';
import { Welcome } from '../welcome/index.ts';
import { startFocusModality } from '../focus-modality/index.ts';
import {
  canonicalizePublicConversation,
  startMobileConversation,
} from './mobile-conversation.ts';
import { startConversationBadges } from './conversation-badges.ts';
import { publicActivityReader, startActivity } from '../activity/index.ts';
import { ExternalMediaConsent } from '../external-media/index.ts';
import { setStickerPrivacy } from '../stickers/index.ts';
import { startAccountSettings } from './account-settings.ts';
import {
  mountOpenMlsRecovery,
  startOpenMlsRecovery,
} from './openmls-recovery.ts';
import { ProtectionSession } from './protection-session.ts';
import {
  pageProtection,
  protectionIncluded,
  rememberProtection,
} from '../openmls-pilot/index.ts';
import type { PageKey } from './pages.ts';
import { mountLanguageSettings, startLanguage } from '../language/index.ts';
import { SessionBoot } from './session-boot.ts';
import { NavigationVisits } from './navigation-visits.ts';
import { startPublicTraffic } from '../public-traffic/index.ts';

function element<T extends HTMLElement>(id: string): T {
  const result = document.getElementById(id);
  if (!result) throw new Error('Interface incomplete.');
  return result as T;
}

startConnectivity();

// A file dropped outside a composer must not navigate away from the app.
startLanguage();
keepPageOnStrayDrop();
startTransientMenus();
startScrollbarFade();
startMarginScroll(() => {
  const feed = element('feed-body');
  return feed.getClientRects().length ? feed : element('workspace');
});
startPhoneViewport();
// Theme first, so the first render already uses the saved device choice.
const appearance = startAppearance();
let connectedAccount: AccountSession | null = null;
let recheckingAccount = false;
const messageReadiness = new MessageReadiness();
const conversationContent = document.createElement('div');
conversationContent.className = 'conversation-content';
// Public @ conversations share the chat column with private ones; static markup only.
const publicChat = document.createElement('div');
publicChat.className = 'public-chat community-scope';
publicChat.innerHTML = t('html.6b9c4f752db1');
document
  .querySelectorAll<HTMLElement>('[data-public-search]')
  .forEach((host) => mountPublicSearch(host, new AbortController().signal));
const topBar = document.querySelector<HTMLElement>('.sidebar > .brand-bar');
if (topBar) startHeaderSearch(topBar);
const publicChatBody = publicChat.lastElementChild as HTMLElement;
let currentPage = '';
const navigationVisits = new NavigationVisits();
let currentHash = '';
let profileAuthenticated = false;
let closePublicProfile: (() => void) | null = null;
function openConversation(): void {
  mobileConversation?.open();
  if (pageKey(appAddress()) !== 'conversas') {
    navigateApp('#chats');
  }
  route();
  element('app-shell').dataset['chatOpen'] = 'true';
  rightColumn?.showChat();
  element('workspace').scrollTop = 0;
  panels?.privateChatOpened();
}
const devices = startDevices({
  changed: async () => {
    // Session and key callbacks also call connection(). Publish panel readiness
    // once, after the complete device/profile recheck, including dirty profiles.
    recheckingAccount = true;
    try {
      await account.refreshPrivate();
    } finally {
      recheckingAccount = false;
    }
    connection();
  },
  linked: (session) => account.acceptLinkedSession(session),
  confirmWallet: () => account.confirmWallet(),
});
const vault = startVault(devices);
const deviceLabels = startDeviceLabels(vault.sync);
devices.useLabels(deviceLabels);
// Settings tips open on tap as well as hover; one listener for the document.
bindSettingTips(document);
const externalMedia = new ExternalMediaConsent({
  profile: () => publicProfiles.exists(),
});
window.addEventListener('storage', (event) =>
  externalMedia.storageChanged(event.key),
);
setStickerPrivacy(externalMedia);
const publicProfiles = startPublicProfile(
  devices,
  externalMedia,
  (host, detail, signal) => communities.previewModeration(host, detail, signal),
);
const conversationBadgeHost = document.getElementById('app-shell');
const conversationBadge = conversationBadgeHost
  ? startConversationBadges(conversationBadgeHost)
  : () => {};
const communities = startCommunities(devices, vault.sync, externalMedia, {
  profiles: publicProfiles.follows,
  publicProfile: () => publicProfiles.exists(),
  blockPublicUser: (peer) => publicProfiles.blockUser(peer),
  profileSafety: publicProfiles.safetyPort,
  publicProfilePage: (host, profile, back) =>
    publicProfiles.show(host, profile, back),
  unreadChanged: (count) => conversationBadge('public', count),
  // Public DMs start from SessionBoot below; the feed uses the signing lane.
  coordinatedStartup: true,
});
// Ranking beside the feed and the Chat | Communities switch (16/10/2026).
// The wallet approval document has no app shell and gets neither.
const appShell = document.getElementById('app-shell');
const rankingSide = appShell
  ? startRankingSide({
      shell: appShell,
      access: devices,
      signedIn: () => connectedAccount !== null,
      scopeChanged: (scope) => rightColumn?.followRanking(scope),
    })
  : null;
const rightColumn =
  appShell && rankingSide
    ? startRightColumn({
        shell: appShell,
        showRanking: (scope) => {
          rankingSide.showScope(scope);
          rankingSide.refresh();
        },
      })
    : null;
const playback = new VoicePlayback();
const callLog = new CallLog(vault.sync);
const calls = startCalls({
  access: devices,
  sync: vault.sync,
  playback,
  before: () => messages.prepareCall(),
  label: (peer) => messages.callLabel(peer),
  history: {
    // A failed vault write keeps the call pending in memory, still listed and retried.
    missed: (call) => {
      void callLog
        .recordMissed(call)
        .catch(() => undefined)
        .finally(() => activity.refresh());
    },
    answered: (id) => {
      void callLog.recordAnswered(id).catch(() => undefined);
    },
  },
});
const openMls = startOpenMlsRecovery(devices, () => account.confirmWallet());
const backups = startBackups(devices, vault.sync, playback, {
  ...(openMls
    ? {
        protectedGroups: openMls.groups,
        protectedText: openMls.conversations,
        protection: openMls.backupProtection,
      }
    : {}),
  reminder: () => account.backupReminder(),
  confirmWallet: () => account.confirmWallet(),
  profile: () => account.backupProfile(),
});
const contacts = startContacts(devices, vault.sync, {
  saved: (contact) => messages.contactSaved(contact),
  open: (peer) => messages.openContact(peer),
  peerPhoto: (host, peer, signal) => messages.peerPhoto(host, peer, signal),
});
// The wallet approval document has no contacts editor.
const contactEditorHost = document.getElementById('contact-editor-host');
if (contactEditorHost) contacts.mountEditor(contactEditorHost);
bindContactShortcuts(document, () => contacts.addContact());
const statuses = startStatus(devices, vault.sync, openMls?.status);
const representatives = startRepresentatives(devices, vault.sync, (message) =>
  account.signStatement(message),
);
const signIn = new SignInWindow({
  shell: () => document.getElementById('app-shell'),
  mount: (host) => {
    account.mount(host, 'window');
    mountEnrollmentLogin(host, devices);
  },
});
const welcome = new Welcome({
  shell: () => document.getElementById('app-shell'),
  firstVisit: !signInStarted(),
  // A visitor has no account yet, so this page never started protected.
  protectedMessaging: protectionIncluded(),
  changed: () => panels?.coverChanged(),
  signIn: () => signIn.open(),
});
const messages = startMessages(devices, vault.sync, {
  ...(openMls
    ? {
        protectedText: openMls.conversations,
        protectedGroups: openMls.groups,
        enterRecoveryCode: () => void openMls.settings.openRestore(),
      }
    : {}),
  externalMedia,
  calls,
  playback,
  openConversation,
  publicSearch: (query, after) => communities.searchDms(query, after),
  openContact: (contact: AddressBookEntry) => {
    contacts.showContact(contact, element('app-shell'));
  },
  addContact: (wallet, alias) =>
    contacts.addContact({ address: wallet.address, alias }),
  directoryChanged: (available) => {
    const shell = document.getElementById('app-shell');
    if (shell) shell.dataset['history'] = available ? 'available' : 'empty';
    welcome.historyChanged(available);
  },
  unreadChanged: (count) => conversationBadge('private', count),
  directorySettled: (session) => sessionBoot.settled(session),
  representatives,
  liveEvent: (event) => {
    communities.dmEvent(event);
    calls.event(event);
    if (event === 'call') return;
    statuses.event(event);
    activity.event(event);
  },
  liveState: (connected) => statuses.liveConnection(connected),
  sharedProfile: () => account.sharedProfile(),
  preferences: () => account.privacyPreferences(),
});
const groupEntrypoints = startGroupEntrypoints({
  available: () => !!connectedAccount && devices.authorized(),
  create: () => messages.createGroup(),
  join: (url) => messages.joinGroup(url),
});
const activity = startActivity(
  {
    publicSnapshot: publicActivityReader(devices),
    requests: () => contacts.incomingRequests(),
    respondRequest: (id, accept) => contacts.respondRequest(id, accept),
    groupInvites: () => messages.groupInvites(),
    respondGroupInvite: (id, accept) => messages.respondGroupInvite(id, accept),
    replies: (read) => communities.publicationNotifications(read),
    markRepliesRead: (ids) => communities.markRepliesRead(ids),
    upvotes: (read) => communities.upvoteNotifications(read),
    markUpvotesRead: (ids) => communities.markUpvotesRead(ids),
    transfers: (read) => communities.pendingTransfers(read),
    moderation: (read) => publicProfiles.moderationNotifications(read),
    mentions: (read) => publicProfiles.mentionNotifications(read),
    markMentionsRead: (ids) => publicProfiles.markMentionsRead(ids),
    follows: (read) => publicProfiles.followNotifications(read),
    markFollowsRead: (ids) => publicProfiles.markFollowsRead(ids),
    markModerationRead: (ids) => {
      publicProfiles.markModerationRead(ids);
      return Promise.resolve();
    },
    missedCalls: async () =>
      (await callLog.missed()).map((call) => ({
        ...call,
        label: messages.callLabel(call.peer),
      })),
    clearMissedCalls: () => callLog.clear(),
  },
  {
    externalMedia,
    countChanged: (count) => {
      document
        .querySelectorAll<HTMLElement>('[data-activity-count]')
        .forEach((badge) => {
          badge.hidden = count === 0;
          badge.textContent = count > 99 ? '99+' : String(count);
        });
    },
  },
);
const accountStickers = startAccountStickers({
  sync: vault.sync,
  perform: (operation, payload) =>
    publicProfiles.stickerPort(operation, payload),
  community: (operation, payload) =>
    communities.stickerPort(operation, payload),
});
const recoveryCodes = openMls?.settings;
const accountSettings = startAccountSettings({
  ...(recoveryCodes ? { recoveryCode: recoveryCodes } : {}),
  languageBlocked: interruptionReason,
  access: devices,
  sync: vault.sync,
  appearance,
  externalMedia,
  account: {
    privacyPreferences: () => account.privacyPreferences(),
    backupReminder: () => account.backupReminder(),
    savePrivacy: (changes) => account.savePrivacy(changes),
  },
  contacts,
});
// Optional session warmups follow the foreground private directory's first load.
const sessionBoot = new SessionBoot((session) => {
  publicProfiles.ready();
  communities.sessionReady();
  contacts.ready();
  activity.ready();
  statuses.ready();
  void vault.ready();
  loadSessionExtras(session.accountId);
  if (!account.approvalPage) accountSettings.ready();
});
// Status rings load once per authorized session; activity has its own wakeups.
let sessionExtrasFor = '';
const accountWallets = startAccountWallets({
  wallets: () => account.detectedWallets(),
  sessionWallet: () => account.sessionWallet(),
  recovery: devices.backupRecovery,
  withAnotherWallet: (work) => account.withAnotherWallet(work),
  confirmWallet: () => account.confirmWallet(),
});
// Each account answers whether its messages are protected; the standalone
// wallet document has no messages.
const protection = new ProtectionSession({
  included: protectionIncluded(),
  active: pageProtection(),
  remember: rememberProtection,
  blocked: interruptionReason,
  restart: () => location.reload(),
  outdated: (needed) => {
    const notice = document.getElementById('update-required');
    if (notice) notice.hidden = !needed;
  },
});
function renderAccountShell(session: AccountSession | null): void {
  const shell = document.getElementById('app-shell');
  if (!shell) return;
  shell.dataset['account'] = session ? 'connected' : 'guest';
  if (!session) shell.dataset['chatOpen'] = 'false';
}
function renderAccountLabel(session: AccountSession | null): void {
  const label = document.getElementById('account-label');
  if (label)
    label.textContent = session
      ? session.name || t('Account connected')
      : t('No account connected');
}
const account = startAccount({
  mobileOpening: true,
  signedOut: (answered) => {
    welcome.sessionRead(answered);
    signIn.sessionRead(answered);
    if (currentPage === 'perfil') route();
  },
  signIn: () => signIn.open(),
  deviceKeysLost: () => devices.keysLost(),
  privacyChanged: (preferences) => messages.applyPrivacy(preferences),
  privateKey: async (session, walletOpening) => {
    const key = await devices.privateKey(session, walletOpening);
    connection();
    return key;
  },
  saveProfile: (session, profile, key) =>
    devices.saveProfile(session, profile, key),
  changed: (session) => {
    navigationVisits.setSession(session);
    connectedAccount = session;
    protection.setSession(session);
    sessionBoot.setSession(session);
    renderAccountShell(session);
    welcome.sessionChanged(!!session);
    signIn.sessionChanged(!!session);
    devices.setSession(session);
    openMls?.linkedHistory.setSession(session);
    vault.setSession(session);
    externalMedia.setSession(session);
    backups.setSession(session);
    contacts.setSession(session);
    accountSettings.setSession(session);
    accountStickers.setSession(session);
    accountWallets.setSession(session);
    deviceLabels.setSession(session);
    messages.setSession(session);
    calls.setSession(session);
    statuses.setSession(session);
    representatives.setSession(session);
    setPublicSession(session);
    activity.setSession(session);
    callLog.reset();
    if (!session) sessionExtrasFor = '';
    panels?.sessionChanged();
    connection();
    renderAccountLabel(session);
    if (profileSessionChanged(currentPage, profileAuthenticated, !!session)) {
      currentPage = '';
      route();
    }
  },
});
// The standalone wallet document has no workspace panels. Identify it through
// the account controller before accessing elements exclusive to the app shell.
const panels = account.approvalPage
  ? null
  : startPanels({
      shell: element('app-shell'),
      feedBody: element('feed-body'),
      publicChat: publicChatBody,
      publicDirectory: element('public-directory'),
      communities: {
        mountFeed: (container, params) => {
          communities.mount(container, null, params);
        },
        leaveFeed: () => {
          communities.pause();
        },
        openDm: (container, id, local) => {
          communities.openDm(container, id, local);
        },
        closeDm: () => {
          communities.closeDm();
        },
        dmDirectory: (node, valid) => communities.dmDirectory(node, valid),
        showProfile: (container, handle) =>
          publicProfiles.show(
            container,
            handle,
            communities.feedReturnTarget(),
          ),
      },
      feedCovered: () => welcome.shown,
      publicChatOpened: () => rightColumn?.showChat(),
    });
// Approval HTML is loaded online and does not install or activate a shell.
const pwa =
  account.approvalPage || installedApplication()
    ? null
    : startPwa({
        waitForIdle: true,
        blockedReason: interruptionReason,
      });

function interruptionReason(): string | null {
  return updateBlockReason({
    authenticated: () => !!connectedAccount,
    account,
    devices,
    vault,
    backups,
    contacts,
    messages,
    statuses,
    representatives,
    activity,
    publicProfiles,
    communities,
    calls,
  });
}

/** Every page feature releases its view before the next page mounts. */
function leaveFeatures(next: PageKey): void {
  messages.leave();
  statuses.leave();
  representatives.leave();
  publicProfiles.leave();
  if (next !== 'perfil') publicProfiles.forgetReturn();
  communities.leave();
  if (next !== 'comunidades') communities.forgetReturn();
  closePublicProfile?.();
  closePublicProfile = null;
  activity.leave();
  backups.leave();
  vault.leave();
}
/** A profile shown in Communities parks the feed as leaving the page would. */
function keepProfileInCommunities(): void {
  const address = communityProfileAddress({
    address: appAddress(),
    from: currentPage,
    phone: matchMedia('(max-width: 700px)').matches,
  });
  if (!address) return;
  history.replaceState(history.state, '', address);
  communities.pause();
}
function canonicalizeRoute(): void {
  const canonical = canonicalAppHash(appAddress());
  if (canonical && canonical !== appAddress())
    history.replaceState(null, '', canonical);
}
function updateMountedPage(key: PageKey): boolean {
  if (currentPage !== key) return false;
  if (key === 'perfil') {
    openSettingsSection(
      element('page-content'),
      requestedSettingsSection(appAddress()),
    );
    return true;
  }
  if (key === 'conversas') {
    if (currentHash !== appAddress()) arrangeWorkspace(key);
    return true;
  }
  return currentHash === appAddress();
}
/** Settings belong to an account; without one the home page is the way in. */
function leaveAccountPages(): void {
  if (!signIn.signedOut || account.approving()) return;
  if (pageKey(appAddress()) === 'perfil')
    history.replaceState(null, '', appHref('split'));
}
function route(): void {
  if (account.approvalPage) {
    renderApprovalPage();
    return;
  }
  leaveAccountPages();
  canonicalizePublicConversation();
  canonicalizeRoute();
  keepProfileInCommunities();
  const key = pageKey(appAddress());
  if (key === null) return;
  if (key !== 'conversas') sessionBoot.release();
  if (updateMountedPage(key)) {
    // Account handles wallet-return fragments; keep profile drafts/camera mounted.
    currentHash = appAddress();
    return;
  }
  navigationVisits.save(
    currentPage,
    element('page-content'),
    element('workspace'),
  );
  if (currentPage !== key) communities.pause();
  currentPage = key;
  currentHash = appAddress();
  element('app-shell').dataset['page'] = key;
  renderPageHeader(key);
  leaveFeatures(key);
  // Templates are static authored content. No user/server input enters HTML.
  profileAuthenticated = !!connectedAccount;
  element('page-content').innerHTML = pageContent(key, profileAuthenticated);
  if (key === 'contatos')
    navigationVisits.restoreContacts(element('page-content'));
  if (key === 'conversas')
    element('page-content').append(conversationContent, publicChat);
  mountAccountPanels(key);
  mountFeature(key);
  navigationVisits.restorePosition(key, element('workspace'));
  document
    .querySelectorAll<HTMLAnchorElement>('nav a[data-route]')
    .forEach((link) => {
      // Another person's public profile is part of the Communities area;
      // the viewer's own one belongs to the bottom bar's profile tab.
      const area =
        key === 'publico' && !publicProfiles.ownProfileOpen()
          ? 'comunidades'
          : key;
      if (link.dataset['route'] === area)
        link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    });
  showAboutLinks();
  const button = document.getElementById('check-updates');
  button?.addEventListener('click', () => {
    void pwa?.check();
  });
  pwa?.render();
  arrangeWorkspace(key);
}
/** The visitor's home page first: the panels read whether it covers them. */
function arrangeWorkspace(key: PageKey): void {
  welcome.routed(key === 'conversas' && plainWorkspace(appAddress()));
  // The approval route returned before this, so workspace panels exist here.
  panels!.routed(key);
}
/** Build-time source and license links live in a template of the shell. */
function showAboutLinks(): void {
  const host = document.querySelector('[data-about-links]');
  const links = document.getElementById('about-app-links');
  if (host && links instanceof HTMLTemplateElement)
    host.replaceChildren(links.content.cloneNode(true));
}
function renderPageHeader(key: PageKey): void {
  const dm =
    key === 'comunidades' && routeParams(appAddress()).get('view') === 'dms';
  const profile =
    key === 'comunidades' && routeParams(appAddress()).has('profile');
  const title = dm
    ? t('Handle messages')
    : profile
      ? pages.publico.title
      : pages[key].title;
  element('page-title').textContent = title;
  // Phones name the screen in the top bar (the page heading is read, not shown).
  const mobileTitle = document.querySelector('[data-mobile-title]');
  if (mobileTitle) mobileTitle.textContent = title;
  element('breadcrumb').textContent =
    title.toLocaleUpperCase(currentLanguage());
  element('page-phase').textContent = dm
    ? t('Individual DMs · E2EE')
    : key === 'publico' || profile
      ? t('Public profile · Open access')
      : key === 'comunidades'
        ? t('Communities · Open access')
        : t('EVM / Solana account · Private messages');
  document.title = t('{0} · 0xDMme', [title]);
}
/** The private profile's choices: privacy and the backup reminder. */
function mountAccountSettings(content: HTMLElement): void {
  const privacySettings = content.querySelector<HTMLElement>(
    '[data-privacy-settings]',
  );
  if (privacySettings) account.mountPrivacy(privacySettings);
  const reminderSettings = content.querySelector<HTMLElement>(
    '[data-reminder-settings]',
  );
  if (reminderSettings) account.mountReminder(reminderSettings);
}
function mountProfileSettings(content: HTMLElement): void {
  mountAccountSettings(content);
  const appearanceSettings = content.querySelector<HTMLElement>(
    '[data-appearance-settings]',
  );
  if (appearanceSettings) {
    appearance.mount(appearanceSettings);
    // Language sits with the theme under "Appearance and language" (16/10/2026).
    mountLanguageSettings(
      appearanceSettings,
      (language) => accountSettings.saveLanguage(language),
      interruptionReason,
    );
  }
  const pushSettings = content.querySelector<HTMLElement>(
    '[data-push-settings]',
  );
  const soundSettings = content.querySelector<HTMLElement>(
    '[data-sound-settings]',
  );
  if (pushSettings && soundSettings)
    messages.mountSettings({ push: pushSettings, sound: soundSettings });
  const callSettings = content.querySelector<HTMLElement>(
    '[data-call-settings]',
  );
  if (callSettings) calls.mountSettings(callSettings);
  const contactSettings = content.querySelector<HTMLElement>(
    '[data-contact-settings-container]',
  );
  if (contactSettings) contacts.mount(contactSettings, 'settings');
  const deviceSettings = content.querySelector<HTMLElement>(
    '[data-device-settings]',
  );
  if (deviceSettings) devices.mount(deviceSettings);
  mountOpenMlsRecovery(content, recoveryCodes);
  const walletSettings = content.querySelector<HTMLElement>(
    '[data-wallet-settings]',
  );
  if (walletSettings) accountWallets.mount(walletSettings);
  const vaultSettings = content.querySelector<HTMLElement>(
    '[data-vault-settings]',
  );
  if (vaultSettings) mountVault(vaultSettings);
}
/** Same vault and backup cards as #vault, now also inside Profile → Vault and backup. */
function mountVault(container: HTMLElement): void {
  vault.mount(container);
  const backupContainer = document.createElement('div');
  backupContainer.className = 'backup-card';
  container.after(backupContainer);
  backups.mount(backupContainer);
}

function mountFeature(key: PageKey): void {
  const content = element('page-content');
  mountProfileSettings(content);
  mountPublicProfiles(content);
  const communityContainer =
    content.querySelector<HTMLElement>('[data-communities]');
  if (communityContainer)
    communities.mount(
      communityContainer,
      element('community-directory'),
      routeParams(appAddress()),
    );
  if (key === 'conversas') {
    messages.resume();
    refreshStatusAuthors();
  }
  mountActivity(key, content);
  if (key === 'perfil')
    startSettingsCategories(
      content,
      bindSettingsSections(content, (id) => {
        if (id === 'devices') devices.stopCamera();
      }),
    );
  mountStatusFeature(key, content);
  const contactContainer = content.querySelector<HTMLElement>(
    '[data-contacts-container]',
  );
  if (key === 'contatos' && contactContainer) contacts.mount(contactContainer);
  const vaultContainer = content.querySelector<HTMLElement>(
    '[data-vault-container]',
  );
  if (key === 'cofre' && vaultContainer) mountVault(vaultContainer);
}
function mountPublicProfiles(content: HTMLElement): void {
  const own = content.querySelector<HTMLElement>(
    '[data-public-profile-settings]',
  );
  if (own) publicProfiles.mount(own);
  const review = content.querySelector<HTMLElement>('[data-moderation-review]');
  if (review)
    publicProfiles.mountReview(review, routeParams(appAddress()).get('id'));
  const view = content.querySelector<HTMLElement>('[data-public-profile-view]');
  if (view)
    closePublicProfile = publicProfiles.show(
      view,
      routeParams(appAddress()).get('handle') ??
        routeParams(appAddress()).get('id'),
      communities.feedReturnTarget(),
    );
}

function mountActivity(key: PageKey, content: HTMLElement): void {
  const container = content.querySelector<HTMLElement>('[data-activity]');
  if (key === 'atividade' && container) activity.mount(container);
}

function mountStatusFeature(key: PageKey, content: HTMLElement): void {
  const container = content.querySelector<HTMLElement>(
    '[data-status-container]',
  );
  if (key === 'status' && container)
    statuses.mount(container, routeParams(appAddress()).get('autor'));
}

function mountAccountPanels(key: PageKey): void {
  if (key === 'publico' || key === 'comunidades') return;
  const container = document.createElement('div');
  container.className = 'account-section';
  element('page-content').prepend(container);
  const mode = key === 'perfil' && connectedAccount ? 'settings' : 'login';
  signIn.place(() => account.mount(container, mode));
  if (!connectedAccount) {
    if (key === 'conversas') welcome.mount(element('page-content'), container);
    return;
  }
  if (key !== 'perfil') return;
  const meter = document.createElement('div');
  meter.className = 'vault-meter';
  container.after(meter);
  vault.mountMeter(meter);
}

function renderApprovalPage(): void {
  element('page-title').textContent = t('Confirm signature');
  element('breadcrumb').textContent = t('ACCOUNT');
  const container = document.createElement('div');
  element('page-content').replaceChildren(container);
  account.mount(container);
  document.title = t('Confirm signature · 0xDMme');
}

function connection(): void {
  if (recheckingAccount) {
    renderConnection();
    return;
  }
  const messagesReady = messageReadiness.update(
    connectedAccount,
    devices.authorized(),
  );
  if (connectedAccount && devices.authorized()) {
    sessionBoot.update(connectedAccount, {
      directoryStarting: messagesReady,
      prioritizeDirectory:
        pageKey(appAddress()) === 'conversas' &&
        appShell?.dataset['contactScope'] !== 'public',
    });
    if (messagesReady) messages.ready();
    calls.ready();
    groupEntrypoints.ready();
  } else sessionBoot.reset();
  renderConnection();
}
function renderConnection(): void {
  element('connection').textContent = networkAvailable()
    ? connectedAccount
      ? devices.authorized()
        ? t('Account connected')
        : t('Session connected · open account in Profile → Devices')
      : t('Connection available · no account connected')
    : t('Offline · saved history available on this device');
}

function loadSessionExtras(accountId: string): void {
  if (sessionExtrasFor === accountId) return;
  sessionExtrasFor = accountId;
  activity.ready();
  refreshStatusAuthors(true);
}
let statusAuthorsAt = 0;
/** Rings and the status row; at most once a minute when returning to Chats. */
function refreshStatusAuthors(force = false): void {
  if (!connectedAccount || !devices.authorized()) return;
  if (!force && Date.now() - statusAuthorsAt < 60_000) return;
  statusAuthorsAt = Date.now();
  // Decoration: if the status list fails, the list simply shows none.
  statuses
    .activeAuthors()
    .then((authors) => {
      messages.statusesChanged(authors);
    })
    .catch(() => {
      messages.statusesChanged(new Set());
    });
}

if (!account.approvalPage) {
  conversationContent.dataset['messagesContainer'] = '';
  messages.mount(conversationContent, element('chat-directory'));
}
document
  .querySelectorAll('#open-search, [data-open-search]')
  .forEach((control) => {
    control.addEventListener('click', () => {
      messages.openSearch(
        appShell?.dataset['contactScope'] === 'public' ? 'public' : 'private',
      );
    });
  });
startFocusModality();
// "/" opens the conversation search unless the person is typing somewhere.
document.addEventListener('keydown', (event) => {
  const target = event.target;
  if (
    event.key !== '/' ||
    event.ctrlKey ||
    event.metaKey ||
    event.altKey ||
    (target instanceof HTMLElement &&
      (target.isContentEditable ||
        ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)))
  )
    return;
  event.preventDefault();
  messages.openSearch(
    appShell?.dataset['contactScope'] === 'public' ? 'public' : 'private',
  );
});
conversationContent.addEventListener('click', (event) => {
  if (
    event.target instanceof Element &&
    event.target.closest('[data-chat-back]')
  ) {
    if (mobileConversation?.close()) return;
    element('app-shell').dataset['chatOpen'] = 'false';
    messages.viewChanged();
  }
});
document.querySelectorAll('[data-route=conversas]').forEach((link) =>
  link.addEventListener('click', () => {
    if (mobileConversation?.close()) return;
    element('app-shell').dataset['chatOpen'] = 'false';
    messages.viewChanged();
  }),
);
if (!account.approvalPage)
  startAppNavigation(() => {
    currentHash = appAddress();
    panels?.canonicalized(currentHash);
  });
const mobileConversation = account.approvalPage
  ? null
  : startMobileConversation({
      shell: element('app-shell'),
      scope: (scope) => panels?.setContactScope(scope),
      changed: () => messages.viewChanged(),
    });
window.addEventListener('hashchange', () => {
  contacts.closeContact();
  route();
  mobileConversation?.restore();
});
const communitiesTab = document.querySelector<HTMLAnchorElement>(
  '.mobile-nav a[data-route=comunidades]',
);
if (communitiesTab && !account.approvalPage)
  startCommunitiesTab({
    link: communitiesTab,
    feedReturn: () => communities.feedReturnTarget(),
  });
window.addEventListener(networkOnlineEvent, connection);
window.addEventListener(networkOfflineEvent, connection);
startEnrollmentEntry(devices);
if (!account.approvalPage) signIn.bind(document, window);
route();
if (!account.approvalPage)
  startPullRefresh({
    enabled: () =>
      currentPage !== '' && matchMedia('(max-width: 700px)').matches,
    refresh: () => {
      reloadPage();
      return Promise.resolve();
    },
  });
if (!account.approvalPage) startPublicTraffic(element('page-content'));
const brandBar = document.querySelector<HTMLElement>('.brand-bar');
if (brandBar && !account.approvalPage) startPhoneBack(brandBar);
mobileConversation?.restore();
connection();

/** Pull to refresh: mounts the current page again, from its top. */
function reloadPage(): void {
  navigationVisits.clear();
  currentPage = '';
  route();
}
function setPublicSession(session: AccountSession | null): void {
  publicProfiles.setSession(session);
  communities.setSession(session);
  rankingSide?.setSession(session);
}
