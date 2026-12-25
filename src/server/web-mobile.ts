import { AccountWalletService } from './account-wallets/index.ts';
import { createRuntimeContentCapacity } from './storage-capacity/index.ts';
import { automaticPublicModeration } from '../shared/public-moderation/index.ts';
import {
  PublicMediaService,
  createPublicMediaHandler,
} from './public-media/index.ts';
import { embeddedBackground } from './background/index.ts';
import { readPoseModerationConfiguration } from './public-moderation/index.ts';
import { Database } from './database/index.ts';
import { AccountService, createAccountHandler } from './account/index.ts';
import {
  PublicProfileService,
  ModerationMedia,
  createPublicProfileHandler,
} from './public-profile/index.ts';
import {
  CommunityService,
  createCommunityHandler,
} from './communities/index.ts';
import { createWebServer, loadWebAssets } from './web-host/index.ts';
import { readWebConfiguration } from './web-configuration/index.ts';
import { DeviceService } from './devices/index.ts';
import { VaultService } from './vault/index.ts';
import { CommunityMediaService } from './community-media/index.ts';
import { ObjectStore } from './object-store/index.ts';
import { MessageService } from './messages/index.ts';
import { MessageLive } from './message-live/index.ts';
import { ContactService } from './contacts/index.ts';
import {
  RepresentativeService,
  DnsDomainResolver,
} from './representatives/index.ts';
import {
  NotificationService,
  readPushConfiguration,
} from './notifications/index.ts';
import {
  readMobileWebConfiguration,
  recordMobileWebEntry,
} from './web-mobile/index.ts';
import { openMobileRecoveryLab } from './web-mobile/openmls-recovery-lab.ts';

let database: Database | undefined;
let recoveryLab: Awaited<ReturnType<typeof openMobileRecoveryLab>>;
let shutdown: (() => Promise<void>) | undefined;
try {
  const config = readWebConfiguration(process.env);
  if (!new URL(config.databaseUrl).pathname.startsWith('/hash_talk_test'))
    throw new Error(
      'Temporary mobile setup requires a dedicated test database.',
    );
  const mobile = await readMobileWebConfiguration();
  const assets = await loadWebAssets();
  const approvalDocument = assets.get('/wallet.html')?.content;
  const recoveryDocument = assets.get('/recovery.html')?.content;
  if (!recoveryDocument) throw new Error('Recovery document missing.');
  if (!approvalDocument) throw new Error('Approval document missing.');
  const moderation = await readPoseModerationConfiguration(process.env);
  const capacity = await createRuntimeContentCapacity(config.contentCapacity);
  database = new Database(
    config.databaseUrl,
    capacity,
    moderation?.acceptedModels ?? [],
  );
  if (!automaticPublicModeration)
    database.publicModeration.pauseAutomaticModeration();
  await database.migrate();
  const objects = new ObjectStore(config.objectDirectory);
  await objects.initialize();
  recoveryLab = await openMobileRecoveryLab({
    enabled: process.env['OPENMLS_RECOVERY_TEST'] === '1',
    connectionString: config.databaseUrl,
    capacity,
    database,
    objects,
  });
  await database.groupMedia.resumeInterrupted();
  await database.statusMedia.resumeInterrupted();
  const background = await embeddedBackground({
    db: database,
    directory: config.objectDirectory,
    origin: mobile.origin,
    moderation,
  });
  const notifications = new NotificationService({
    signals: database.workSignals,
    store: database.daily,
    devices: database.devices,
    config: readPushConfiguration(process.env),
  });
  const messages = new MessageService(database, database.devices, objects, {
    notifications,
    representatives: new RepresentativeService(
      database.representatives,
      new DnsDomainResolver(),
      mobile.origin,
    ),
  });
  const publicProfiles = new PublicProfileService(
    database.publicProfiles,
    database.devices,
    database.profileSocial,
    new ModerationMedia({
      profiles: database.publicProfiles,
      communities: database.communities,
    }),
  );
  const communityMedia = new CommunityMediaService({
    store: database.communityMedia,
    directory: config.objectDirectory,
    environment: process.env,
  });
  await communityMedia.initialize();
  const communities = new CommunityService(
    database.communities,
    database.devices,
    database.communityPosts,
    { discovery: database.communityDiscovery, media: communityMedia },
  );
  const host = createWebServer({
    ...mobile,
    database,
    assets,
    objects,
    publicMedia: createPublicMediaHandler(
      new PublicMediaService(
        {
          profiles: database.publicProfiles,
          communities: database.communities,
          media: database.communityMedia,
        },
        config.objectDirectory,
      ),
    ),
    publicProfiles: createPublicProfileHandler(
      (handle) => publicProfiles.read(handle),
      publicProfiles,
    ),
    communities: createCommunityHandler({
      rankingSignals: database.workSignals,
      origin: mobile.origin,
      views: (input) => database!.communityViews.observe(input),
      shareClicks: (input) => database!.communityViews.shareClicks(input),
      accounts: (period, after, order, tags) =>
        database!.communityRanking.accountsPage(period, after, {
          order: order ?? 'trending',
          tags: tags === true,
        }),
      read: (id) => communities.read(id),
      readAddress: (slug) => communities.readAddress(slug),
      list: (after) => communities.list(after),
      feed: (filter, after) => communities.feed(filter, after),
      explore: (filter, after) => communities.explore(filter, after),
      post: (id, post) => communities.post(id, post),
      upvoters: (id, post, after) => communities.upvoters(id, post, after),
      postPage: (id, after, tag) => communities.postPage(id, after, tag),
      replies: (id, parent, after) => communities.replies(id, parent, after),
      discussion: (id, parent, selection) =>
        communities.discussion(id, parent, selection),
      tags: (id, after) => communities.tags(id, after),
    }),
    account: createAccountHandler({
      ...(recoveryLab ? { openMlsPilot: recoveryLab.operate } : {}),
      communities,
      publicProfiles,
      live: new MessageLive(database.changes),
      contacts: new ContactService(database.contacts, database.devices),
      wallets: new AccountWalletService({
        store: database.accountWallets,
        origin: mobile.origin,
      }),
      messages,
      notifications,
      devices: new DeviceService(database.devices, mobile.origin),
      vault: new VaultService({
        store: database.vault,
        devices: database.devices,
        objects,
      }),
      origin: mobile.origin,
      approvalDocument,
      recoveryDocument,
      service: new AccountService({
        store: database.authentication,
        ...(recoveryLab ? { protectedAccounts: recoveryLab.accounts } : {}),
        origin: mobile.origin,
      }),
    }),
  });
  shutdown = async () => {
    await host.close();
    await background.close();
    await communityMedia.close();
    await messages.close();
    await notifications.close();
    await recoveryLab?.close();
    await database?.close();
  };
  let closing = false;
  const close = () => {
    if (closing) return;
    closing = true;
    const deadline = setTimeout(() => process.exit(1), 8000);
    deadline.unref();
    clearTimeout(lifetime);
    void host
      .close()
      .then(() => background.close())
      .then(() => communityMedia.close())
      .then(() => messages.close())
      .then(() => notifications.close())
      .then(() => recoveryLab?.close())
      .then(() => database?.close())
      .then(() => clearTimeout(deadline))
      .catch(() => {
        process.exitCode = 1;
      });
  };
  const lifetime = setTimeout(close, 60 * 60 * 1000);
  lifetime.unref();
  await new Promise<void>((resolve, reject) => {
    host.server.once('error', reject);
    host.server.listen(mobile.port, mobile.address, resolve);
  });
  host.server.on('error', () => {
    process.exitCode = 1;
    close();
  });
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
  await database.workSignals.start().catch(() => {
    process.stderr.write('Signaling unavailable; reconnection scheduled.\n');
  });
  background.start();
  notifications.start();
  await recordMobileWebEntry(mobile.origin);
  process.stdout.write(
    'Temporary mobile setup started; access details in .local/WEB_MOBILE_ACESSO.md.\n',
  );
} catch {
  if (shutdown) await shutdown();
  else {
    await recoveryLab?.close();
    await database?.close();
  }
  process.stderr.write(
    'Mobile setup unavailable. Check the test database and private certificate/configuration.\n',
  );
  process.exitCode = 1;
}
