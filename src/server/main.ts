import { AccountWalletService } from './account-wallets/index.ts';
import { startOperationalHealth } from './operational-health/index.ts';
import { createRuntimeContentCapacity } from './storage-capacity/index.ts';
import { automaticPublicModeration } from '../shared/public-moderation/index.ts';
import { createEngagementHandler } from './engagement-metrics/index.ts';
import {
  PublicMediaService,
  createPublicMediaHandler,
} from './public-media/index.ts';
import { backgroundMode, embeddedBackground } from './background/index.ts';
import { readPoseModerationConfiguration } from './public-moderation/index.ts';
import { readWebConfiguration } from './web-configuration/index.ts';
import { Database } from './database/index.ts';
import { CommunityMediaService } from './community-media/index.ts';
import { ObjectStore } from './object-store/index.ts';
import { createWebServer, loadWebAssets } from './web-host/index.ts';
import { AccountService, createAccountHandler } from './account/index.ts';
import {
  readMessageProtection,
  startMessageProtection,
} from './message-protection/index.ts';
import {
  PublicProfileService,
  ModerationMedia,
  createPublicProfileHandler,
} from './public-profile/index.ts';
import {
  CommunityService,
  createCommunityHandler,
} from './communities/index.ts';
import { chmod } from 'node:fs/promises';
import { DeviceService } from './devices/index.ts';
import { VaultService } from './vault/index.ts';
import { MessageService } from './messages/index.ts';
import { MessageLive } from './message-live/index.ts';
import { ContactService } from './contacts/index.ts';
import { CallService, readTurnConfiguration } from './calls/index.ts';
import {
  RepresentativeService,
  DnsDomainResolver,
} from './representatives/index.ts';
import { NotificationService } from './notifications/index.ts';
import {
  readPushClientConfiguration,
  dispatchPush,
} from './push-sender/index.ts';

let database: Database | undefined;
let protection: Awaited<ReturnType<typeof startMessageProtection>> | undefined;
let stopApplication: (() => Promise<void>) | undefined;
let releaseCommunityMediaOwner: (() => void) | undefined;
let operationalHealth: ReturnType<typeof startOperationalHealth> | undefined;

try {
  const config = readWebConfiguration(process.env);
  const protectedAccounts = readMessageProtection(process.env);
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
    config.isolatedCommunityUploads ? 'web-isolated-community-uploads' : 'web',
  );
  const objects = new ObjectStore(config.objectDirectory);
  if (!automaticPublicModeration)
    database.publicModeration.pauseAutomaticModeration();
  await database.migrate();
  await objects.initialize();
  await database.vault.resumeInterrupted();
  await database.attachments.resumeInterrupted();
  await database.groupMedia.resumeInterrupted();
  await database.statusMedia.resumeInterrupted();
  if (protectedAccounts)
    protection = await startMessageProtection({
      accounts: protectedAccounts,
      connectionString: config.databaseUrl,
      capacity,
      database,
      objects,
    });
  const push = readPushClientConfiguration(process.env);
  const background =
    backgroundMode(process.env) === 'embedded'
      ? await embeddedBackground({
          db: database,
          directory: config.objectDirectory,
          origin: config.origin,
          moderation,
        })
      : null;
  const notifications = new NotificationService({
    signals: database.workSignals,
    store: database.daily,
    devices: database.devices,
    config: push,
    ...(push
      ? {
          send: (subscription, _config, delivery) =>
            dispatchPush(push, subscription, delivery),
        }
      : {}),
  });
  const messages = new MessageService(database, database.devices, objects, {
    notifications,
    representatives: new RepresentativeService(
      database.representatives,
      new DnsDomainResolver(),
      config.origin,
    ),
  });
  if (!(await database.healthy())) throw new Error('Database unavailable.');
  const live = new MessageLive(database.changes);
  const calls = new CallService({
    store: database.calls,
    messages,
    changes: database.changes,
    changed: (accounts) => live.wakeCalls(accounts),
    config: readTurnConfiguration(process.env),
    ...(push ? { wake: (invitation) => notifications.wake(invitation) } : {}),
  });
  notifications.bindCalls((session, directory) =>
    calls.incoming(session, directory),
  );
  const publicProfiles = new PublicProfileService(
    database.publicProfiles,
    database.devices,
    database.profileSocial,
    new ModerationMedia({
      profiles: database.publicProfiles,
      communities: database.communities,
    }),
  );
  const communityMedia = config.isolatedCommunityUploads
    ? undefined
    : new CommunityMediaService({
        store: database.communityMedia,
        directory: config.objectDirectory,
        environment: process.env,
      });
  if (communityMedia && config.profile === 'staging')
    releaseCommunityMediaOwner = await database.claimMediaOwner(() =>
      process.exit(1),
    );
  await communityMedia?.initialize();
  const communities = new CommunityService(
    database.communities,
    database.devices,
    database.communityPosts,
    {
      discovery: database.communityDiscovery,
      ...(communityMedia ? { media: communityMedia } : {}),
    },
  );
  const host = createWebServer({
    origin: config.origin,
    assets,
    database,
    objects,
    engagement: createEngagementHandler({
      origin: config.origin,
      trustUnixProxy: Boolean(config.socketPath),
      observe: (input) => database!.engagementMetrics.observe(input),
      observeVisitor: (input) =>
        database!.engagementMetrics.observeVisitor(input),
      recordFailures: (summary) =>
        database!.engagementMetrics.noteCollectionFailure(summary),
    }),
    publicMedia: createPublicMediaHandler(
      new PublicMediaService(
        {
          profiles: database.publicProfiles,
          communities: database.communities,
          media: database.communityMedia,
          stickers: database.publicProfiles.stickers,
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
      origin: config.origin,
      views: (input) => database!.communityViews.observe(input),
      shareClicks: (input) => database!.communityViews.shareClicks(input),
      accounts: (period, after, order, tags) =>
        database!.communityRanking.accountsPage(period, after, {
          order: order ?? 'trending',
          tags: tags === true,
        }),
      read: (id) => communities.read(id),
      readAddress: (slug) => communities.readAddress(slug),
      followers: (id, after, tab) => communities.followerPage(id, after, tab),
      list: (after) => communities.list(after),
      suggestions: (query) => communities.suggestions(query),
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
      trustUnixProxy: config.socketPath !== undefined,
      isolatedCommunityUploads: config.isolatedCommunityUploads === true,
      communities,
      publicProfiles,
      calls,
      live,
      notifications,
      contacts: new ContactService(database.contacts, database.devices),
      wallets: new AccountWalletService({
        store: database.accountWallets,
        origin: config.origin,
      }),
      messages,
      devices: new DeviceService(database.devices, config.origin),
      vault: new VaultService({
        store: database.vault,
        devices: database.devices,
        objects,
      }),
      service: new AccountService({
        store: database.authentication,
        origin: config.origin,
        ...(protection ? { protectedAccounts: protection.accounts } : {}),
      }),
      origin: config.origin,
      approvalDocument,
      recoveryDocument,
      ...(config.walletConnectProjectId
        ? { walletConnectProjectId: config.walletConnectProjectId }
        : {}),
      ...(config.gifSearchKey ? { gifSearchKey: config.gifSearchKey } : {}),
      ...(protection ? { openMlsPilot: protection.operate } : {}),
    }),
  });
  await new Promise<void>((resolve, reject) => {
    host.server.once('error', reject);
    const listening = () => {
      host.server.removeListener('error', reject);
      resolve();
    };
    if (config.socketPath) host.server.listen(config.socketPath, listening);
    else host.server.listen(config.port, '127.0.0.1', listening);
  });
  // Nginx connects through the socket; the private network namespace exposes no host TCP port.
  if (config.socketPath) await chmod(config.socketPath, 0o666);
  let closing = false;
  stopApplication = async () => {
    const hostResult = await Promise.allSettled([
      host.close(),
      operationalHealth?.close(),
    ]);
    const results = [
      ...hostResult,
      ...(await Promise.allSettled([
        background?.close(),
        communityMedia?.close(),
        messages.close(),
        notifications.close(),
      ])),
    ];
    releaseCommunityMediaOwner?.();
    releaseCommunityMediaOwner = undefined;
    await protection?.close();
    await database?.close();
    if (results.some((result) => result.status === 'rejected'))
      throw new Error('Incomplete shutdown.');
  };
  const shutdown = () => {
    if (closing) return;
    closing = true;
    const deadline = setTimeout(() => process.exit(1), 8_000);
    deadline.unref();
    void stopApplication?.()
      .catch(() => {
        process.stderr.write('Local shutdown failed.\n');
        process.exitCode = 1;
      })
      .finally(() => {
        clearTimeout(deadline);
      });
  };
  host.server.on('error', () => {
    process.stderr.write('Local web service failed.\n');
    process.exitCode = 1;
    shutdown();
  });
  operationalHealth = startOperationalHealth({
    server: host.server,
    database,
    directory: config.objectDirectory,
  });
  host.server.on('error', () =>
    operationalHealth?.note({ reason: 'web-server-error' }),
  );
  await database.workSignals.start().catch(() => {
    process.stderr.write('Signaling unavailable; reconnection scheduled.\n');
  });
  background?.start();
  notifications.start();
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  process.stdout.write(
    `0xDMme: ${config.profile} environment at ${config.origin}. Use only synthetic data.\n`,
  );
} catch {
  if (!stopApplication) {
    releaseCommunityMediaOwner?.();
    await protection?.close();
  }
  await (stopApplication ? stopApplication() : database?.close())?.catch(
    () => {},
  );
  process.stderr.write(
    'Local setup did not start. Check the configuration, build and dedicated 0xDMme database.\n',
  );
  process.exitCode = 1;
}
