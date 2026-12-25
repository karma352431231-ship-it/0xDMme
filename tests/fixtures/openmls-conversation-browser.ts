import { encodeProfileCard } from '../../src/client/message-profile/index.ts';
import { PilotLinkHistory } from '../../src/client/openmls-pilot/link-history.ts';
import { hasRecoveryMaterial } from '../../src/client/openmls-pilot/recovery-material-store.ts';
import type { PilotHandleTurn } from '../../src/client/openmls-pilot/handle-conversations.ts';
import { socialAttachment } from '../../src/shared/social-media/index.ts';
import { PilotHandleConversations } from '../../src/client/openmls-pilot/handle-conversations.ts';
import { PilotHandleIdentity } from '../../src/client/openmls-pilot/handle-identity.ts';
import {
  readSocialDirectory,
  socialAuthority,
} from '../../src/client/social-dm/authority.ts';
import { newSecret } from '../../src/client/device-keys/index.ts';
import { messageBody } from '../../src/shared/messages/index.ts';
import {
  verifyRemoval,
  personalRemoval,
} from '../../src/shared/backups/index.ts';
import {
  BackupReader,
  BackupWriter,
} from '../../src/client/backup-archive/index.ts';
import { PilotBackupProtection } from '../../src/client/openmls-pilot/index.ts';
import { downloadProtectedBackupMedia } from '../../src/client/messages/protected-media.ts';
import type { BackupRecord } from '../../src/client/backup-records/index.ts';
import { encode } from '../../src/shared/account/index.ts';
import { PilotStatus } from '../../src/client/openmls-pilot/index.ts';
import { StatusPublication } from '../../src/client/status/publication.ts';
import { statusPacket, statusEnvelope } from '../../src/shared/status/index.ts';
import { PeerIdentity } from '../../src/client/peer-identity/index.ts';
import { VaultSync } from '../../src/client/vault-sync/index.ts';
import { downloadStatusPhoto } from '../../src/client/status/media.ts';
import { attachmentContent } from '../../src/shared/attachments/index.ts';
import { dailyViews } from '../../src/client/daily-text/index.ts';
import type { ProtectedDirectOncePayload } from '../../src/client/openmls-pilot/index.ts';
import {
  AccountError,
  base64,
  accountSession,
  keys,
  object,
} from '../../src/shared/account/index.ts';
import { directoryEvent, fingerprint } from '../../src/shared/devices/index.ts';
import {
  decodeDailyText,
  encodeDailyText,
} from '../../src/shared/daily/index.ts';
import { prepareRecoveryCode } from '../../src/client/openmls-pilot/recovery-code.ts';
import {
  browserGroupEvents,
  verifyBrowserGroupConversation,
  verifyRecoveredBrowserGroup,
  verifyLinkedGroupHistory,
} from './openmls-group-conversation-browser.ts';
import {
  stageAttachment,
  uploadAttachments,
  downloadAttachment,
} from '../../src/client/attachments/index.ts';
import { recordServerResponse } from '../../src/client/connectivity/index.ts';
import type { DirectoryEvent } from '../../src/shared/devices/index.ts';
import { ProtectedHistory } from '../../src/client/messages/protected-history.ts';
import { ProtectedMedia } from '../../src/client/messages/protected-media.ts';
import type { OpenMlsBindings } from '../../src/client/openmls-pilot/bindings.ts';
import { knownPilotPackages } from '../../src/client/openmls-pilot/device-package-pool.ts';
import { offeredPackageLimit } from '../../src/shared/openmls-pilot/device-package-pool.ts';
import {
  PilotConversations,
  restoreMessaging,
} from '../../src/client/openmls-pilot/index.ts';
import type { VaultAuthority } from '../../src/client/vault-authority/index.ts';

type Role = 'alice' | 'bob' | 'fresh' | 'linked';

function expect(condition: unknown, explanation: string): asserts condition {
  if (!condition) throw new Error(explanation);
}

function actor(role: Role, signal: AbortSignal) {
  async function send(action: string, input?: unknown) {
    const response = await fetch('/fixture', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role, action, input }),
      signal,
    });
    if (!response.ok)
      throw new AccountError(
        response.status,
        `Synthetic ${role} ${action} failed (${response.status}).`,
      );
    return (await response.json()) as unknown;
  }
  async function authority(): Promise<VaultAuthority> {
    const data = object(await send('authority'));
    keys(data, ['session', 'directory', 'events']);
    const events = data['events'];
    expect(Array.isArray(events), 'Synthetic test authority lacks events.');
    return {
      session: accountSession(data['session']),
      directory: fingerprint(data['directory']),
      events: events.map(directoryEvent),
      epoch: directoryEvent(events.at(-1)).epoch,
      offline: false,
      key: () =>
        Promise.reject(
          new Error('Protected text must not open a classical vault key.'),
        ),
      async sign(statement) {
        const proof = await send('sign', statement);
        expect(
          typeof proof === 'string',
          'Synthetic signer returned an invalid proof.',
        );
        return proof;
      },
    };
  }
  return {
    authority,
    request: (input: unknown) => send('operate', input),
    group: () => send('group'),
    groupRequest: (operation: string, payload: Record<string, unknown>) =>
      send('group-api', { operation, payload }),
    upload: (operation: string, payload: Record<string, unknown>) =>
      send('upload', { operation, payload }),
    blockAttachmentRecipient: () => send('block-attachment-recipient'),
    approve: () => send('authorize'),
    link: () => send('link'),
  };
}

async function enrollCode(input: {
  runtime: OpenMlsBindings;
  client: ReturnType<typeof actor>;
  signal: AbortSignal;
}): Promise<string> {
  const { runtime, client, signal } = input;
  const authority = await client.authority();
  const draft = prepareRecoveryCode({
    session: accountSession(authority.session),
    current: null,
    signal,
    port: {
      runtime: () => Promise.resolve(runtime),
      withSigner: (work) => work(authority),
      operate: (_, payload) => client.request(payload),
    },
  });
  const code = draft.code;
  try {
    await draft.save();
    return code;
  } finally {
    draft.close();
  }
}

export async function verifyInstalledConversationParts(
  runtime: OpenMlsBindings,
) {
  const signal = AbortSignal.timeout(90_000);
  const clients = {
    alice: actor('alice', signal),
    bob: actor('bob', signal),
    fresh: actor('fresh', signal),
    linked: actor('linked', signal),
  };
  const alice = await clients.alice.authority();
  const bob = await clients.bob.authority();
  const code = await enrollCode({ runtime, client: clients.alice, signal });
  await enrollCode({ runtime, client: clients.bob, signal });
  const accounts = new Map([
    [alice.session.deviceId, clients.alice],
    [bob.session.deviceId, clients.bob],
  ]);
  const port = {
    runtime: () => Promise.resolve(runtime),
    request: (authority: VaultAuthority, payload: Record<string, unknown>) =>
      accounts.get(authority.session.deviceId)!.request(payload),
    publish: (authority: VaultAuthority, wire: string) =>
      accounts
        .get(authority.session.deviceId)!
        .request(JSON.parse(wire) as unknown),
  };
  const service = new PilotConversations(port);
  await Promise.all([
    service.activate(alice, signal),
    service.activate(bob, signal),
  ]);
  const handleIdentity = await prepareHandleIdentity({
    authority: alice,
    client: clients.alice,
    port,
    service,
  });
  const bobHandle = await prepareHandleIdentity({
    authority: bob,
    client: clients.bob,
    port,
    service,
  });
  const handleMessages = await verifyHandleConversation({
    port,
    alice,
    bob,
    aliceHandle: handleIdentity.handle,
    bobHandle: bobHandle.handle,
    clients,
    signal,
  });
  const preparedPackages = await knownPilotPackages(bob.session);
  expect(
    preparedPackages.length === offeredPackageLimit,
    'Bob did not persist the bounded KeyPackage reserve.',
  );
  expect(
    new Set(preparedPackages).size === offeredPackageLimit,
    'Bob reused a prepared KeyPackage.',
  );
  const firstId = crypto.randomUUID();
  const first = 'Synthetic application message from Alice';
  const reply = 'Synthetic application reply from Bob';
  await service.send({
    authority: alice,
    peer: bob.session.accountId,
    peerHistory: bob.events,
    id: firstId,
    text: first,
    signal,
  });
  const received = await service.read({
    authority: bob,
    peer: alice.session.accountId,
    peerHistory: alice.events,
    before: null,
    signal,
  });
  expect(
    received.items.some(({ id, text }) => id === firstId && text === first),
    'Bob did not receive the protected message.',
  );
  const remaining = new Set(await knownPilotPackages(bob.session));
  expect(
    preparedPackages.filter((hash) => !remaining.has(hash)).length === 1 &&
      remaining.size >= offeredPackageLimit - 1 &&
      remaining.size <= offeredPackageLimit,
    'Bob did not retire the consumed package after the durable session commit.',
  );
  const replyId = crypto.randomUUID();
  const replyText = encodeDailyText({
    text: reply,
    reply: firstId,
    forwarded: false,
  });
  const replyDraft = {
    authority: bob,
    peer: alice.session.accountId,
    peerHistory: alice.events,
    id: replyId,
    text: replyText,
    signal,
  };
  let accepted = false;
  const interrupted = new PilotConversations({
    ...port,
    async publish(authority, wire) {
      await port.publish(authority, wire);
      accepted = true;
      throw new Error('Synthetic interruption after acceptance.');
    },
  });
  await interrupted.send(replyDraft).catch((error: unknown) => {
    if (!accepted) throw error;
  });
  expect(accepted, 'The interrupted publication never reached the server.');
  expect(
    (await knownPilotPackages(bob.session)).length === offeredPackageLimit,
    'Bob did not refill the consumed KeyPackage.',
  );

  service.clear();
  const afterRestart = new PilotConversations(port);
  await afterRestart.send(replyDraft);
  const incoming = await afterRestart.read({
    authority: alice,
    peer: bob.session.accountId,
    peerHistory: bob.events,
    before: null,
    signal,
  });
  expect(
    incoming.items.some(
      ({ id, text }) =>
        id === replyId && decodeDailyText(text).reply === firstId,
    ),
    'Alice did not receive the linked reply.',
  );
  await verifyDirectActions(afterRestart, alice, bob, firstId);
  const profileId = crypto.randomUUID(),
    profile = encodeProfileCard({
      name: 'Synthetic protected profile',
      revision: 1,
      photo: null,
    });
  await afterRestart.send({
    authority: alice,
    peer: bob.session.accountId,
    peerHistory: bob.events,
    id: profileId,
    profile,
    signal,
  });
  const receivedProfile = await afterRestart.read({
    authority: bob,
    peer: alice.session.accountId,
    peerHistory: alice.events,
    before: null,
    profileOnly: true,
    signal,
  });
  expect(
    receivedProfile.items.some(
      (row) =>
        row.id === profileId && row.kind === 'profile' && row.text === profile,
    ),
    'Protected private profile card did not open.',
  );

  const consumedOnce = await sendDirectOnce(
    afterRestart,
    alice,
    bob,
    clients.alice.groupRequest,
  );
  await verifyDirectOnce({
    service: afterRestart,
    recipient: bob,
    sender: alice,
    message: consumedOnce,
    api: clients.bob.groupRequest,
  });
  await verifyProtectedDaily(clients, alice.session.accountId, consumedOnce.id);
  const recoveredOnce = await sendDirectOnce(
    afterRestart,
    bob,
    alice,
    clients.bob.groupRequest,
  );
  const linkedOnce = await sendDirectOnce(
    afterRestart,
    bob,
    alice,
    clients.bob.groupRequest,
  );
  const statusService = new PilotStatus(port, afterRestart);
  const status = await publishProtectedStatus(
    statusService,
    bob,
    clients.bob.groupRequest,
  );
  await verifyProtectedStatus({
    pilot: statusService,
    recipient: alice,
    author: bob,
    api: clients.alice.groupRequest,
    status,
  });
  const group = browserGroupEvents(await clients.alice.group());
  const groupMessages = await verifyBrowserGroupConversation({
    events: group,
    runtime,
    alice: {
      authority: alice,
      request: clients.alice.request,
      groupApi: clients.alice.groupRequest,
    },
    bob: {
      authority: bob,
      request: clients.bob.request,
      groupApi: clients.bob.groupRequest,
    },
  });
  const fileInput = {
    sender: bob,
    recipient: alice,
    api: clients.bob.upload,
  };
  const attachment = await sendTestAttachment(afterRestart, fileInput);
  await cancelInterruptedAttachment(port, fileInput);
  const backup = await protectedBackupFixture({
    service: afterRestart,
    port,
    authority: alice,
    peer: bob,
    ids: [firstId, replyId, consumedOnce.id, attachment.id, profileId],
    onceText: consumedOnce.text,
  });
  const linkedAuthority = await verifyLinkedDirectHistory({
    clients,
    port,
    service: afterRestart,
    bob,
    ids: [firstId, replyId, attachment.id],
    signal,
  });
  const linkedService = new PilotConversations({
    ...port,
    request: (_, payload) => clients.linked.request(payload),
    publish: (_, wire) => clients.linked.request(JSON.parse(wire) as unknown),
  });
  await verifyDirectOnce({
    service: linkedService,
    recipient: linkedAuthority,
    sender: bob,
    message: linkedOnce,
    api: clients.linked.groupRequest,
  });
  await verifyProtectedStatus({
    pilot: statusService,
    recipient: linkedAuthority,
    author: bob,
    api: clients.linked.groupRequest,
    status,
  });
  await verifyLinkedGroupHistory({
    events: group,
    runtime,
    ...groupMessages,
    alice: {
      authority: linkedAuthority,
      request: clients.linked.request,
      groupApi: clients.linked.groupRequest,
    },
    bob: {
      authority: bob,
      request: clients.bob.request,
      groupApi: clients.bob.groupRequest,
    },
  });
  await verifyLinkedHandleHistory({
    bob,
    clients,
    port,
    source: await clients.alice.authority(),
    linked: linkedAuthority,
    bobHandle: bobHandle.handle,
    original: handleIdentity,
    messages: handleMessages,
    signal,
  });
  const restored = await recoverConversation({
    clients,
    runtime,
    code,
    signal,
    bob,
    port,
    bobService: afterRestart,
    first,
    reply,
  });
  await restoreProtectedBackup(backup, restored.authority);
  let missedHandle: Awaited<ReturnType<typeof sendToPendingHandle>> | undefined;
  const protectedHandle = await prepareHandleIdentity({
    async beforeReady(peer) {
      missedHandle = await sendToPendingHandle({
        port,
        bob,
        bobHandle: bobHandle.handle,
        peer,
        signal,
      });
    },
    authority: restored.authority,
    client: clients.fresh,
    port: { ...port, request: (_, payload) => clients.fresh.request(payload) },
    service: restored.service,
    previous: handleIdentity,
  });
  expect(
    protectedHandle.root.archiveKey === handleIdentity.root.archiveKey &&
      protectedHandle.root.identityKey === handleIdentity.root.identityKey &&
      protectedHandle.alias !== handleIdentity.alias,
    'Handle recovery changed the pseudonymous identity or reused the old alias.',
  );
  await verifyRecoveredHandleConversation({
    port: { ...port, request: (_, payload) => clients.fresh.request(payload) },
    authority: restored.authority,
    handle: protectedHandle.handle,
    peer: bobHandle.handle,
    messages: handleMessages,
    pending: missedHandle,
    signal,
  });
  expect(
    await missedHandle?.delivered(protectedHandle.handle.events),
    'A handle message opened with the account key was not delivered.',
  );
  await verifyProtectedBackupCleanup({
    backup,
    id: replyId,
    alice: restored.authority,
    bob,
    service: restored.service,
    clients,
    bobService: afterRestart,
  });
  await verifyRecoveredBrowserGroup({
    events: group,
    runtime,
    ...groupMessages,
    alice: {
      authority: restored.authority,
      request: clients.fresh.request,
      groupApi: clients.fresh.groupRequest,
    },
    bob: {
      authority: bob,
      request: clients.bob.request,
      groupApi: clients.bob.groupRequest,
    },
  });
  await verifyDirectOnce({
    service: restored.service,
    recipient: restored.authority,
    sender: bob,
    message: recoveredOnce,
    api: clients.fresh.groupRequest,
  });
  await verifyProtectedStatus({
    pilot: statusService,
    recipient: restored.authority,
    author: bob,
    api: clients.fresh.groupRequest,
    status,
  });
  await assertRecoveredAttachment({
    ...restored,
    sender: bob,
    attachment,
    deny: clients.bob.blockAttachmentRecipient,
  });
  for (const id of [status.text.id, status.photo.id]) {
    await clients.fresh.groupRequest('status-read', { id }).then(
      () => {
        throw new Error('Blocked status remained readable.');
      },
      (error: unknown) =>
        expect(
          error instanceof AccountError && error.status === 404,
          'Blocked status failed unexpectedly.',
        ),
    );
    await clients.bob.groupRequest('status-remove', { id });
  }
  return {
    sentAndReplied: true,
    preparedPackagePoolRefilledAfterDurableJoin: true,
    groupConversationAndRecoveredHistory: true,
    recoveredSentAndReceivedHistory: true,
    recoveredProtectedAttachment: true,
    blockedCachedAttachment: true,
    cancelledAttachmentAfterLostReceipt: true,
    directViewOnce: true,
    protectedStatus: true,
    protectedBackup: true,
    protectedHandleIdentity: true,
    linkedDirectHistory: true,
    linkedGroupHistory: true,
    linkedHandleHistory: true,
    protectedHandleMedia: true,
    protectedLongHandleText: true,
    protectedDirectProfile: true,
    linkedStatusAndViewOnce: true,
  };
}

async function verifyLinkedDirectHistory(input: {
  clients: Record<Role, ReturnType<typeof actor>>;
  port: ConstructorParameters<typeof PilotConversations>[0];
  service: PilotConversations;
  bob: VaultAuthority;
  ids: string[];
  signal: AbortSignal;
}) {
  const { clients, port, service, bob, signal } = input;
  await clients.alice.link();
  const source = await clients.alice.authority();
  const linked = await clients.linked.authority();
  const pending = await sendToPendingDevice({
    port,
    service,
    source,
    linked,
    bob,
    api: clients.bob.groupRequest,
    signal,
  });
  const ids = [...input.ids, pending.id];
  const targetPort = {
    ...port,
    request: (_: VaultAuthority, payload: Record<string, unknown>) =>
      clients.linked.request(payload),
    publish: (_: VaultAuthority, wire: string) =>
      clients.linked.request(JSON.parse(wire) as unknown),
  };
  const target = new PilotConversations(targetPort);
  await target.activate(linked, signal);
  await pending.finishOnce(target, clients.linked.groupRequest);
  const before = await target.read({
    authority: linked,
    peer: bob.session.accountId,
    peerHistory: bob.events,
    before: null,
    signal,
  });
  expect(
    before.items.every(({ id }) => id === pending.once) &&
      !(await hasRecoveryMaterial(linked.session)),
    'Linked device already held a permanent account archive root.',
  );
  const history = new PilotLinkHistory(port, service);
  await history.sync(source, signal);
  await history.sync(source, signal);
  const after = await target.read({
    authority: linked,
    peer: bob.session.accountId,
    peerHistory: bob.events,
    before: null,
    signal,
  });
  expect(
    ids.every((id) => after.items.some((item) => item.id === id)) &&
      !(await hasRecoveryMaterial(linked.session)),
    'QR linked history did not open with scoped message grants.',
  );
  target.clear();
  return linked;
}

/** What people send while the account has a device without messaging keys. */
async function sendToPendingDevice(input: {
  port: ConstructorParameters<typeof PilotConversations>[0];
  service: PilotConversations;
  source: VaultAuthority;
  linked: VaultAuthority;
  bob: VaultAuthority;
  api: ReturnType<typeof actor>['groupRequest'];
  signal: AbortSignal;
}) {
  const { port, service, source, linked, bob, api, signal } = input;
  const toSource = {
    authority: bob,
    peer: source.session.accountId,
    peerHistory: source.events,
    signal,
  };
  const id = crypto.randomUUID();
  const text = 'Synthetic message beside a pending device';
  await service.send({ ...toSource, id, text });
  await service.send({
    authority: source,
    peer: bob.session.accountId,
    peerHistory: bob.events,
    id: crypto.randomUUID(),
    text: 'Synthetic answer from an account with a pending device',
    signal,
  });
  const received = await service.read({
    authority: source,
    peer: bob.session.accountId,
    peerHistory: bob.events,
    before: null,
    signal,
  });
  expect(
    received.items.some((item) => item.id === id && item.text === text),
    'A pending device held back a private message.',
  );
  await protectedBackupFixture({
    service,
    port,
    authority: source,
    peer: bob,
    ids: [id],
    onceText: 'Synthetic text outside this backup',
  });
  // The upload is stored for the devices ready now; the send stops before it.
  let saved: ProtectedDirectOncePayload | undefined;
  const once = crypto.randomUUID();
  const onceText = `Synthetic direct ephemeral ${once}`;
  const draft = {
    ...toSource,
    id: once,
    once: {
      content: () => Promise.resolve({ text: onceText }),
      api,
      save: (payload: ProtectedDirectOncePayload) => {
        saved = payload;
        return Promise.resolve();
      },
    },
  };
  await new PilotConversations({
    ...port,
    publish: () => Promise.reject(new Error('Synthetic interrupted send.')),
  })
    .send(draft)
    .then(
      () => expect(false, 'The interrupted send succeeded.'),
      () => undefined,
    );
  expect(saved, 'The view-once upload was not stored.');
  const previous = saved;
  return {
    id,
    once,
    /** The device became ready meanwhile, so the stored upload is replaced. */
    async finishOnce(
      reader: PilotConversations,
      open: ReturnType<typeof actor>['groupRequest'],
    ) {
      await service.send({ ...draft, once: { ...draft.once, previous } });
      await verifyDirectOnce({
        service: reader,
        recipient: linked,
        sender: bob,
        message: { id: once, text: onceText },
        api: open,
      });
    },
  };
}

/** Bob's handle writes while the other handle waits for a device to be ready. */
async function sendToPendingHandle(input: {
  port: ConstructorParameters<typeof PilotConversations>[0];
  bob: VaultAuthority;
  bobHandle: VaultAuthority;
  peer: VaultAuthority;
  signal: AbortSignal;
}) {
  const { port, bob, bobHandle, peer, signal } = input;
  const open = () =>
    new PilotHandleConversations(port).open({
      privateAuthority: bob,
      handle: bobHandle,
      signal,
    });
  const id = crypto.randomUUID();
  const text = `Synthetic handle text beside a pending device ${id}`;
  const turn = await open();
  try {
    await turn.send({
      id,
      text,
      peer: peer.session.accountId,
      peerHistory: peer.events,
    });
  } finally {
    turn.close();
  }
  return {
    id,
    text,
    async delivered(history: readonly DirectoryEvent[]) {
      const reader = await open();
      try {
        const page = await reader.read(peer.session.accountId, history, {
          before: null,
        });
        return page.items.find((item) => item.id === id)?.received === true;
      } finally {
        reader.close();
      }
    },
  };
}

async function verifyLinkedHandleHistory(input: {
  bob: VaultAuthority;
  clients: Record<Role, ReturnType<typeof actor>>;
  port: ConstructorParameters<typeof PilotConversations>[0];
  source: VaultAuthority;
  linked: VaultAuthority;
  bobHandle: VaultAuthority;
  original: Awaited<ReturnType<typeof prepareHandleIdentity>>;
  messages: Awaited<ReturnType<typeof verifyHandleConversation>>;
  signal: AbortSignal;
}) {
  const {
    clients,
    port,
    source,
    linked,
    bobHandle,
    original,
    messages,
    signal,
  } = input;
  const linkedPort = {
    ...port,
    request: (_: VaultAuthority, payload: Record<string, unknown>) =>
      clients.linked.request(payload),
    publish: (_: VaultAuthority, wire: string) =>
      clients.linked.request(JSON.parse(wire) as unknown),
  };
  let pending: Awaited<ReturnType<typeof sendToPendingHandle>> | undefined;
  const local = await prepareHandleIdentity({
    async beforeReady(peer) {
      pending = await sendToPendingHandle({
        port,
        bob: input.bob,
        bobHandle,
        peer,
        signal,
      });
    },
    authority: linked,
    client: clients.linked,
    port: linkedPort,
    service: new PilotConversations(linkedPort),
    previous: original,
  });
  expect(
    !(await hasRecoveryMaterial(local.handle.session)),
    'QR linked handle received a permanent recovery root.',
  );
  const transfer = new PilotLinkHistory(port, new PilotConversations(port));
  await transfer.sync(source, signal);
  await verifyRecoveredHandleConversation({
    port: linkedPort,
    authority: linked,
    handle: local.handle,
    peer: bobHandle,
    messages,
    pending,
    signal,
  });
  const reader = await new PilotHandleConversations(linkedPort).open({
    privateAuthority: linked,
    handle: local.handle,
    signal,
  });
  try {
    const page = await reader.read(
      bobHandle.session.accountId,
      bobHandle.events,
      { before: null },
    );
    const once = page.items.find((item) => item.id === messages.once.id);
    expect(once, 'Linked handle once placeholder missing.');
    const metadata = decodeDailyText(once.text).viewOnce;
    expect(metadata, 'Linked handle once metadata missing.');
    const scope = {
      scope: 'public',
      peer: bobHandle.session.accountId,
      id: once.id,
      hash: metadata.hash,
    };
    const status = object(
      await clients.linked.groupRequest('view-once-status', scope),
    );
    const opened = await reader.openOnce({
      id: once.id,
      sender: bobHandle.session.accountId,
      metadata,
      status,
      open: () =>
        clients.linked.groupRequest('view-once-open-installed', scope),
    });
    expect(
      opened.text === messages.once.text,
      'Linked handle could not open the one-time body.',
    );
  } finally {
    reader.close();
  }
}

async function prepareHandleIdentity(input: {
  authority: VaultAuthority;
  client: ReturnType<typeof actor>;
  port: ConstructorParameters<typeof PilotConversations>[0];
  service: PilotConversations;
  previous?: { secret: string; alias: string };
  /** Runs once the handle lists this device and it still has no keys. */
  beforeReady?: (handle: VaultAuthority) => Promise<void>;
}) {
  const { authority, client, port, service, previous } = input;
  if (!previous)
    await client.groupRequest('handle-profile', {
      handle: `pq${authority.session.accountId.slice(0, 8)}`,
    });
  const api = (operation: string, payload: Record<string, unknown>) =>
    client.groupRequest(`handle-${operation}`, payload);
  const directory = await readSocialDirectory(api, null);
  const secret = previous?.secret ?? newSecret();
  const alias = crypto.randomUUID();
  const handle = await socialAuthority({
    privateAuthority: authority,
    directory,
    secret,
    api,
    alias,
  });
  await input.beforeReady?.(handle);
  const pilot = new PilotHandleIdentity(port, service);
  const proof = await pilot.activate({
    privateAuthority: authority,
    handle,
    signal: AbortSignal.timeout(45000),
  });
  expect(
    proof.reference.accountId === handle.session.accountId &&
      proof.reference.accountId !== authority.session.accountId &&
      handle.session.deviceId !== authority.session.deviceId,
    'Handle messaging exposed private identifiers.',
  );
  return {
    secret,
    alias: handle.session.deviceId,
    root: proof.reference,
    handle,
  };
}

async function verifyHandleConversation(input: {
  port: ConstructorParameters<typeof PilotConversations>[0];
  alice: VaultAuthority;
  bob: VaultAuthority;
  aliceHandle: VaultAuthority;
  bobHandle: VaultAuthority;
  clients: Record<Role, ReturnType<typeof actor>>;
  signal: AbortSignal;
}) {
  const { port, alice, bob, aliceHandle, bobHandle, clients, signal } = input;
  await clients.alice.groupRequest('handle-open', {
    peer: bobHandle.session.accountId,
  });
  const transport = new PilotHandleConversations(port);
  const a = await transport.open({
    privateAuthority: alice,
    handle: aliceHandle,
    signal,
  });
  const b = await transport.open({
    privateAuthority: bob,
    handle: bobHandle,
    signal,
  });
  const first = {
    id: crypto.randomUUID(),
    text: 'Synthetic protected handle first',
  };
  const reply = {
    id: crypto.randomUUID(),
    text: 'Synthetic protected handle reply',
  };
  try {
    await a.send({
      ...first,
      peer: bobHandle.session.accountId,
      peerHistory: bobHandle.events,
    });
    const received = await b.read(
      aliceHandle.session.accountId,
      aliceHandle.events,
      { before: null },
    );
    expect(
      received.items.some(
        (row) => row.id === first.id && row.text === first.text,
      ),
      'Protected handle text did not reach the native recipient.',
    );
    await b.send({
      ...reply,
      peer: aliceHandle.session.accountId,
      peerHistory: aliceHandle.events,
    });
    const incoming = await a.read(
      bobHandle.session.accountId,
      bobHandle.events,
      { before: null },
    );
    expect(
      incoming.items.some(
        (row) => row.id === reply.id && row.text === reply.text,
      ),
      'Protected handle reply did not open.',
    );
    const long = {
      id: crypto.randomUUID(),
      text: 'Synthetic long handle ' + 'x'.repeat(1_500_000),
    };
    await a.send({
      ...long,
      peer: bobHandle.session.accountId,
      peerHistory: bobHandle.events,
    });
    const longRead = await b.read(
      aliceHandle.session.accountId,
      aliceHandle.events,
      { before: null },
    );
    expect(
      longRead.items.some(
        (row) => row.id === long.id && row.text === long.text,
      ),
      'Large protected handle message differs.',
    );
    const once = {
      id: crypto.randomUUID(),
      text: 'Synthetic once for QR handle',
    };
    await b.send({
      id: once.id,
      peer: aliceHandle.session.accountId,
      peerHistory: aliceHandle.events,
      once: {
        scope: 'public',
        content: () => Promise.resolve({ text: once.text }),
        api: clients.bob.groupRequest,
        save: () => Promise.resolve(),
      },
    });
    await a.read(bobHandle.session.accountId, bobHandle.events, {
      before: null,
    });
    const media = await verifyHandleMedia({
      a,
      b,
      alice,
      bob,
      aliceHandle,
      bobHandle,
      clients,
    });
    const snapshot = await clients.alice.groupRequest(
      'handle-personal-snapshot',
      {},
    );
    const page = object(
      await clients.alice.groupRequest('handle-personal-page', {
        snapshot,
        after: 0,
      }),
    );
    expect(
      Array.isArray(page['items']) &&
        page['items'].length === 5 &&
        Array.isArray(page['recovery']) &&
        page['recovery'].length === 0,
      'Native handle history did not preserve the protected packets.',
    );
    const wire = JSON.stringify(page);
    expect(
      !wire.includes(alice.session.accountId) &&
        !wire.includes(bob.session.accountId) &&
        !wire.includes(alice.session.deviceId) &&
        !wire.includes(bob.session.deviceId) &&
        !wire.includes(first.text) &&
        !wire.includes(reply.text),
      'Native handle history disclosed a private identity or plaintext.',
    );
    return { first, reply, long, once, media };
  } finally {
    a.close();
    b.close();
  }
}
async function verifyHandleMedia(input: {
  a: PilotHandleTurn;
  b: PilotHandleTurn;
  alice: VaultAuthority;
  bob: VaultAuthority;
  aliceHandle: VaultAuthority;
  bobHandle: VaultAuthority;
  clients: Record<Role, ReturnType<typeof actor>>;
}) {
  const { a, b, alice, bob, aliceHandle, bobHandle, clients } = input;
  const id = crypto.randomUUID();
  const caption = 'Synthetic protected handle photo';
  const bytes = base64(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3xkAAAAASUVORK5CYII=',
    1024,
  );
  const account = `dm-media:${alice.session.accountId}`;
  const peer = bobHandle.session.accountId;
  const attachment = await stageAttachment({
    account,
    id,
    selection: {
      name: 'synthetic.png',
      type: 'image/png',
      image: true,
      bytes,
      thumbnail: null,
    },
    caption,
  });
  let uploads = 0;
  const draft = {
    id,
    peer,
    peerHistory: bobHandle.events,
    attachment,
    socialMedia: 'photo' as const,
    upload: () => {
      uploads++;
      return uploadAttachments({
        account,
        message: id,
        peer,
        content: attachment,
        api: (operation, payload) =>
          clients.alice.groupRequest(`handle-${operation}`, {
            ...payload,
            ...(operation === 'attachment-reserve' ? { media: 'photo' } : {}),
          }),
      });
    },
  };
  await a.send(draft);
  await a.send(draft);
  expect(uploads === 1, 'Accepted handle photo was uploaded again.');
  const page = await b.read(aliceHandle.session.accountId, aliceHandle.events, {
    before: null,
  });
  const row = page.items.find((item) => item.id === id);
  expect(row?.kind === 'attachment', 'Protected handle image missing.');
  const content = socialAttachment(JSON.parse(row.text) as unknown, 'photo');
  const actual = await downloadAttachment({
    account: `dm-media:${bob.session.accountId}`,
    message: id,
    file: content.file,
    thumbnail: false,
    image: true,
    api: (operation, payload) =>
      clients.bob.groupRequest(`handle-${operation}`, payload),
    snapshot: undefined,
    guard: () => {},
  });
  expect(
    content.caption === caption && encode(actual) === encode(bytes),
    'Native handle attachment differs.',
  );
  return { id, caption };
}

async function verifyRecoveredHandleConversation(input: {
  port: ConstructorParameters<typeof PilotConversations>[0];
  authority: VaultAuthority;
  handle: VaultAuthority;
  peer: VaultAuthority;
  messages: Awaited<ReturnType<typeof verifyHandleConversation>>;
  pending?: { id: string; text: string } | undefined;
  signal: AbortSignal;
}) {
  const turn = await new PilotHandleConversations(input.port).open({
    privateAuthority: input.authority,
    handle: input.handle,
    signal: input.signal,
  });
  try {
    const page = await turn.read(
      input.peer.session.accountId,
      input.peer.events,
      { before: null },
    );
    expect(
      [
        input.messages.first,
        input.messages.reply,
        input.messages.long,
        ...(input.pending ? [input.pending] : []),
      ].every((expected) =>
        page.items.some(
          (row) => row.id === expected.id && row.text === expected.text,
        ),
      ),
      'Independent recovery did not restore both sides of the handle chat.',
    );
    const media = page.items.find((row) => row.id === input.messages.media.id);
    expect(media?.kind === 'attachment', 'Recovered handle media missing.');
    const content = socialAttachment(
      JSON.parse(media.text) as unknown,
      'photo',
    );
    expect(
      content.caption === input.messages.media.caption,
      'Recovered handle attachment descriptor differs.',
    );
  } finally {
    turn.close();
  }
}

type BackupFixtureInput = {
  service: PilotConversations;
  port: ConstructorParameters<typeof PilotConversations>[0];
  authority: VaultAuthority;
  peer: VaultAuthority;
  ids: string[];
  onceText: string;
};
async function protectedBackupFixture(input: BackupFixtureInput) {
  const { service, port, peer, ids, onceText } = input;
  const walletKey = await crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
  const authority = {
    ...input.authority,
    key: () => Promise.resolve(walletKey),
  };
  const protection = new PilotBackupProtection(port, service);
  const signal = AbortSignal.timeout(45000);
  const writer = await BackupWriter.create(authority, protection);
  const listed = await service.backupPage(authority, '0', signal);
  for (const id of ids) {
    const entry = listed.items.find((row) => row.id === id);
    expect(entry, 'The protected backup discovery omitted a message.');
    const page = await service.read({
      authority,
      peer: peer.session.accountId,
      peerHistory: peer.events,
      before: null,
      message: id,
      signal,
    });
    const item = page.items.find((row) => row.id === id);
    expect(
      item?.hash === entry.hash,
      'The protected backup item hash differs.',
    );
    expect(
      !item.text.includes(onceText),
      'View-once content escaped into the protected archive.',
    );
    const row: BackupRecord = {
      type: 'message',
      id,
      hash: item.hash,
      peer: item.peer,
      own: item.own,
      kind: item.kind,
      sequence: item.sequence,
      text: item.text,
    };
    await writer.add(row, () => {});
    if (item.kind === 'attachment')
      await appendProtectedBackupMedia({ authority, service, writer, row });
  }
  const file = await writer.finish([], () => {});
  expect(
    (await file.slice(0, 8).text()) === '0xDMme02',
    'The backup did not use the protected format.',
  );
  const reader = await BackupReader.open(authority, file, () => {}, protection);
  expect(
    reader.complete && reader.targets.length === ids.length,
    'The protected backup is incomplete.',
  );
  reader.close();
  const walletOnly = {
    ...authority,
    session: { ...authority.session, deviceId: crypto.randomUUID() },
  };
  const denied = await BackupReader.open(
    walletOnly,
    file,
    () => {},
    protection,
  ).then(
    () => false,
    () => true,
  );
  expect(denied, 'A wallet-only device opened the protected backup.');
  return {
    file,
    walletKey,
    protection,
    ids,
    hash: reader.hash,
    targets: listed.items,
  };
}

async function appendProtectedBackupMedia(input: {
  authority: VaultAuthority;
  service: PilotConversations;
  writer: BackupWriter;
  row: Extract<BackupRecord, { type: 'message' }>;
}) {
  const { authority, service, writer, row } = input;
  const content = attachmentContent(JSON.parse(row.text) as unknown);
  for (const thumbnail of [false, true]) {
    const file = thumbnail ? content.thumbnail : content.file;
    if (!file) continue;
    const bytes = await downloadProtectedBackupMedia(service, {
      authority,
      thumbnail,
      view: { ...row, state: 'Export', transport: 'openmls' },
      guard: () => {},
    });
    try {
      await writer.add(
        {
          type: 'media',
          id: file.ref.id,
          hash: file.ref.hash,
          message: row.id,
          thumbnail,
          bytes: encode(bytes),
        },
        () => {},
      );
    } finally {
      bytes.fill(0);
    }
  }
}

async function restoreProtectedBackup(
  backup: Awaited<ReturnType<typeof protectedBackupFixture>>,
  authority: VaultAuthority,
) {
  const reader = await BackupReader.open(
    { ...authority, key: () => Promise.resolve(backup.walletKey) },
    backup.file,
    () => {},
    backup.protection,
  );
  try {
    expect(
      reader.complete &&
        reader.targets.length === backup.ids.length &&
        backup.ids.every((id) => reader.targets.some((item) => item.id === id)),
      'Independent recovery did not open the complete protected backup.',
    );
  } finally {
    reader.close();
  }
}

async function verifyProtectedBackupCleanup(input: {
  backup: Awaited<ReturnType<typeof protectedBackupFixture>>;
  id: string;
  alice: VaultAuthority;
  bob: VaultAuthority;
  service: PilotConversations;
  bobService: PilotConversations;
  clients: Record<Role, ReturnType<typeof actor>>;
}) {
  const target = input.backup.targets.find(({ id }) => id === input.id);
  expect(target, 'The cleanup item was missing from the exported backup.');
  async function clean(
    authority: VaultAuthority,
    client: ReturnType<typeof actor>,
  ) {
    const proof = {
      deviceId: authority.session.deviceId,
      directory: authority.directory,
      payload: {
        backup: input.backup.hash,
        revision: authority.events.length,
        items: [{ kind: 'message', id: target!.id, hash: target!.hash }],
      },
    };
    const signature = await authority.sign(
      messageBody(
        authority.session.accountId,
        authority.session.deviceId,
        'personal-clean',
        proof,
      ),
    );
    const request = { ...proof, signature };
    const response = object(
      await client.groupRequest('personal-clean', request),
    );
    expect(
      response['status'] === 'cleaned' && Array.isArray(response['items']),
      'Protected cleanup was not committed.',
    );
    const receipt = personalRemoval(response['items'][0]);
    await verifyRemoval(authority.session.accountId, receipt, authority.events);
    const retry = object(await client.groupRequest('personal-clean', request));
    expect(retry['released'] === 0, 'Protected cleanup was charged twice.');
  }
  const read = (
    service: PilotConversations,
    authority: VaultAuthority,
    peer: VaultAuthority,
  ) =>
    service.read({
      authority,
      peer: peer.session.accountId,
      peerHistory: peer.events,
      before: null,
      message: input.id,
      signal: AbortSignal.timeout(45000),
    });
  await clean(input.alice, input.clients.fresh);
  expect(
    (await read(input.service, input.alice, input.bob)).items.length === 0,
    'The cleaned protected copy remained visible.',
  );
  expect(
    (await read(input.bobService, input.bob, input.alice)).items.length === 1,
    'Personal cleanup deleted the peer copy.',
  );
  await clean(input.bob, input.clients.bob);
  expect(
    (await read(input.bobService, input.bob, input.alice)).items.length === 0,
    'The second cleaned copy remained visible.',
  );
}

async function publishProtectedStatus(
  pilot: PilotStatus,
  authority: VaultAuthority,
  api: ReturnType<typeof actor>['groupRequest'],
) {
  const access = {
    withVault: <T>(
      _offline: boolean,
      work: (value: VaultAuthority) => Promise<T>,
    ) => work(authority),
    withLocalVault: <T>(
      _locator: unknown,
      work: (value: VaultAuthority) => Promise<T>,
    ) => work(authority),
  };
  const identities = new PeerIdentity(new VaultSync(access));
  const text = await StatusPublication.create({
    authority,
    pilot,
    text: 'Synthetic protected status',
    selection: null,
    excluded: new Set(),
  });
  const bytes = base64(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3xkAAAAASUVORK5CYII=',
    1024,
  );
  const photo = await StatusPublication.create({
    authority,
    pilot,
    text: 'Synthetic protected photo',
    selection: {
      name: 'synthetic.png',
      type: 'image/png',
      image: true,
      bytes,
      thumbnail: null,
    },
    excluded: new Set(),
  });
  try {
    for (const draft of [text, photo])
      await draft.publish({ authority, identities, api });
    return { text: { id: text.id }, photo: { id: photo.id, bytes } };
  } finally {
    text.close();
    photo.close();
  }
}

async function verifyProtectedStatus(input: {
  pilot: PilotStatus;
  recipient: VaultAuthority;
  author: VaultAuthority;
  api: ReturnType<typeof actor>['groupRequest'];
  status: Awaited<ReturnType<typeof publishProtectedStatus>>;
}) {
  const { pilot, recipient, author, api, status } = input;
  const read = async (id: string) => {
    const raw = object(await api('status-read', { id }));
    const packet = statusPacket(raw['packet']);
    const envelope = statusEnvelope(raw['envelope']);
    expect(
      packet.version === 2 && envelope.version === 2,
      'The status used an unprotected format.',
    );
    return pilot.open({
      authority: recipient,
      packet,
      envelope,
      publisher: raw['publisher'],
      linked: raw['linked'],
      history: author.events,
      now: Date.now(),
    });
  };
  expect(
    (await read(status.text.id)) === 'Synthetic protected status',
    'The protected text status differs.',
  );
  const content = attachmentContent(JSON.parse(await read(status.photo.id)));
  const bytes = await downloadStatusPhoto({
    id: status.photo.id,
    file: content.file,
    thumbnail: false,
    api,
    guard: () => {},
  });
  expect(
    content.caption === 'Synthetic protected photo' &&
      bytes.length === status.photo.bytes.length &&
      bytes.every((value, index) => value === status.photo.bytes[index]),
    'The protected status photo differs from its original.',
  );
}

async function verifyProtectedDaily(
  clients: { alice: ReturnType<typeof actor>; bob: ReturnType<typeof actor> },
  peer: string,
  id: string,
) {
  const api = clients.bob.groupRequest;
  const candidates = object(await api('daily-state', { peer }));
  expect(
    typeof candidates['unread'] === 'number' && candidates['unread'] > 0,
    'The protected messages did not contribute unread activity.',
  );
  const pending = await api('daily-private-candidates', {});
  expect(
    Array.isArray(pending) && pending.some((raw) => object(raw)['id'] === id),
    'The protected message did not enter the private notification candidates.',
  );
  await api('daily-read', { peer, ids: [id] });
  const receipts = await clients.alice.groupRequest('daily-receipts', {
    ids: [id],
  });
  expect(
    Array.isArray(receipts) && receipts.includes(id),
    'The protected daily receipt was not shared according to the recipient preference.',
  );
  const after = await api('daily-private-candidates', {});
  expect(
    Array.isArray(after) && !after.some((raw) => object(raw)['id'] === id),
    'The read protected message remained a notification candidate.',
  );
  await api('daily-dismiss-notifications', { peer });
  const dismissed = object(await api('daily-state', { peer }));
  expect(
    dismissed['unread'] === 0,
    'Dismissing protected notifications did not clear the unread badge.',
  );
}

async function verifyDirectActions(
  service: PilotConversations,
  alice: VaultAuthority,
  bob: VaultAuthority,
  id: string,
) {
  const signal = AbortSignal.timeout(45000);
  const read = (recipient: VaultAuthority, peer: VaultAuthority) =>
    service.read({
      authority: recipient,
      peer: peer.session.accountId,
      peerHistory: peer.events,
      before: null,
      signal,
    });
  const original = (await read(alice, bob)).items.find((row) => row.id === id);
  expect(original, 'The direct action target is unavailable.');
  const target = { id, hash: original.hash, author: alice.session.accountId };
  const send = (
    sender: VaultAuthority,
    peer: VaultAuthority,
    type: 'edit' | 'pin' | 'reaction',
    text: string,
  ) =>
    service.send({
      authority: sender,
      peer: peer.session.accountId,
      peerHistory: peer.events,
      id: crypto.randomUUID(),
      text,
      relation: { ...target, type },
      signal,
    });
  await send(bob, alice, 'edit', 'Unauthorized edit').then(
    () => {
      throw new Error('An unauthorized direct edit was admitted.');
    },
    (error: unknown) =>
      expect(
        error instanceof AccountError && error.status === 403,
        'Unauthorized direct edit failed unexpectedly.',
      ),
  );
  await send(alice, bob, 'edit', 'Synthetic edited direct message');
  await send(bob, alice, 'reaction', '👍');
  await send(bob, alice, 'pin', 'pin:always');
  const projected = dailyViews((await read(bob, alice)).items).find(
    (row) => row.id === id,
  );
  expect(
    projected?.edited &&
      projected.content.text === 'Synthetic edited direct message' &&
      projected.ownReaction === '👍' &&
      projected.pin,
    'Protected direct actions did not project into the original message.',
  );
}

async function sendDirectOnce(
  service: PilotConversations,
  sender: VaultAuthority,
  recipient: VaultAuthority,
  api: ReturnType<typeof actor>['groupRequest'],
) {
  const id = crypto.randomUUID();
  const text = `Synthetic direct ephemeral ${id}`;
  let saved: ProtectedDirectOncePayload | undefined;
  const draft = {
    authority: sender,
    peer: recipient.session.accountId,
    peerHistory: recipient.events,
    id,
    once: {
      content: () => Promise.resolve({ text }),
      api,
      save: (payload: ProtectedDirectOncePayload) => {
        saved = payload;
        return Promise.resolve();
      },
    },
  };
  await service.send(draft);
  expect(saved, 'The protected one-time upload did not enter the outbox.');
  await service.send({ ...draft, once: { ...draft.once, previous: saved } });
  return { id, text };
}

async function verifyDirectOnce(input: {
  service: PilotConversations;
  recipient: VaultAuthority;
  sender: VaultAuthority;
  message: { id: string; text: string };
  api: ReturnType<typeof actor>['groupRequest'];
}) {
  const { service, recipient, sender, message, api } = input;
  const page = await service.read({
    authority: recipient,
    peer: sender.session.accountId,
    peerHistory: sender.events,
    before: null,
    signal: AbortSignal.timeout(45000),
  });
  const row = page.items.find(({ id }) => id === message.id);
  expect(
    row?.text,
    'The protected direct read is missing its view-once placeholder.',
  );
  const daily = decodeDailyText(row.text);
  expect(
    daily.text === '' && daily.viewOnce,
    'The direct archive contains the view-once body.',
  );
  const metadata = daily.viewOnce;
  const scope = {
    scope: 'private',
    peer: sender.session.accountId,
    id: message.id,
    hash: metadata.hash,
  };
  await api('view-once-open', scope).then(
    () => {
      throw new Error('The browser opened a mobile-only direct message.');
    },
    (error: unknown) =>
      expect(
        error instanceof AccountError && error.status === 403,
        'The browser returned an unexpected view-once result.',
      ),
  );
  const status = object(await api('view-once-status', scope));
  const open = () =>
    service.openOnce({
      local: recipient.session,
      authority: recipient,
      id: message.id,
      sender: sender.session.accountId,
      metadata,
      status,
      open: () => api('view-once-open-installed', scope),
    });
  const attempts = await Promise.allSettled([open(), open()]);
  expect(
    attempts.filter(
      (result) =>
        result.status === 'fulfilled' && result.value.text === message.text,
    ).length === 1,
    'The direct view-once delivery did not open exactly once.',
  );
  expect(
    attempts.filter(
      (result) =>
        result.status === 'rejected' &&
        result.reason instanceof AccountError &&
        result.reason.status === 410,
    ).length === 1,
    'The duplicate one-time opening was not refused.',
  );
}

interface TestFileInput {
  sender: VaultAuthority;
  recipient: VaultAuthority;
  api: ReturnType<typeof actor>['upload'];
}

async function testFileDraft({ sender, recipient, api }: TestFileInput) {
  const id = crypto.randomUUID();
  const bytes = Uint8Array.of(91, 2, 235, 42, 73, 0, 197);
  const attachment = await stageAttachment({
    account: sender.session.accountId,
    id,
    selection: {
      name: 'synthetic.bin',
      type: 'application/octet-stream',
      image: false,
      bytes,
      thumbnail: null,
    },
    caption: 'Protected attachment from Bob',
  });
  let uploads = 0;
  const draft = {
    authority: sender,
    peer: recipient.session.accountId,
    peerHistory: recipient.events,
    id,
    attachment,
    upload: () => {
      uploads++;
      return uploadAttachments({
        account: sender.session.accountId,
        message: id,
        peer: recipient.session.accountId,
        content: attachment,
        api,
      });
    },
  };
  return { draft, id, bytes, uploads: () => uploads };
}

async function sendTestAttachment(
  service: PilotConversations,
  input: TestFileInput,
) {
  const { draft, id, bytes, uploads } = await testFileDraft(input);
  await service.send(draft);
  await service.send(draft);
  expect(uploads() === 1, 'The accepted attachment was uploaded again.');
  return { id, bytes };
}

async function cancelInterruptedAttachment(
  port: ConstructorParameters<typeof PilotConversations>[0],
  input: TestFileInput,
): Promise<void> {
  const { draft, id } = await testFileDraft(input);
  const interrupted = new Error(
    'Synthetic interruption after attachment acceptance.',
  );
  const service = new PilotConversations({
    ...port,
    async publish(authority, wire, signal) {
      await port.publish(authority, wire, signal);
      throw interrupted;
    },
  });
  const lost = await service.send(draft).then(
    () => false,
    (error: unknown) => error === interrupted,
  );
  expect(lost, 'The interrupted attachment was never accepted.');
  await service.discardAttachment({
    authority: draft.authority,
    peer: draft.peer,
    id,
    cancelUpload: () => input.api('attachment-cancel', { message: id }),
  });
  const { items } = await service.read({
    authority: input.recipient,
    peer: input.sender.session.accountId,
    peerHistory: input.sender.events,
    before: null,
    signal: AbortSignal.timeout(10_000),
  });
  expect(
    !items.some((item) => item.id === id),
    'The cancelled attachment remained visible.',
  );
}

async function assertRecoveredAttachment({
  service,
  authority,
  sender,
  attachment,
  deny,
}: {
  service: PilotConversations;
  authority: VaultAuthority;
  sender: VaultAuthority;
  attachment: { id: string; bytes: Uint8Array<ArrayBuffer> };
  deny: () => Promise<unknown>;
}) {
  const history = new ProtectedHistory({
    available: () => true,
    changed: () => {},
    failed: () => {},
    read: (peer, before, signal) =>
      service.read({
        authority,
        peer,
        peerHistory: sender.events,
        before,
        signal,
      }),
  });
  const peer = sender.session.accountId;
  history.open(peer);
  try {
    await history.refresh();
    const view = history
      .combine(null, peer)
      ?.find(({ id }) => id === attachment.id);
    expect(
      view?.kind === 'attachment',
      'The recovered file is missing from the chat.',
    );
    recordServerResponse();
    const media = new ProtectedMedia(
      {
        withVault: (_, work) => work(authority),
        withLocalVault: () =>
          Promise.reject(new Error('An online authorization was expected.')),
      },
      service,
      history,
    );
    const bytes = await media.read(view, false);
    expect(
      bytes.length === attachment.bytes.length &&
        bytes.every((byte, index) => byte === attachment.bytes[index]),
      'The recovered attachment bytes changed.',
    );
    await deny();
    const blocked = await media.read(view, false).then(
      () => false,
      (error: unknown) =>
        error instanceof Error && /\(423\)/u.test(error.message),
    );
    expect(blocked, 'The cached copy opened after consent was revoked.');
  } finally {
    history.close();
  }
}

async function recoverConversation(input: {
  clients: Record<Role, ReturnType<typeof actor>>;
  runtime: OpenMlsBindings;
  code: string;
  signal: AbortSignal;
  bob: VaultAuthority;
  port: ConstructorParameters<typeof PilotConversations>[0];
  bobService: PilotConversations;
  first: string;
  reply: string;
}) {
  const { clients, runtime, code, signal, bob, port, first, reply } = input;
  const owner = await clients.alice.authority();
  const missed = {
    id: crypto.randomUUID(),
    text: 'Synthetic message opened only with the recovery code',
  };
  await input.bobService.send({
    ...missed,
    authority: bob,
    peer: owner.session.accountId,
    peerHistory: owner.events,
    signal,
  });
  const pending = await clients.fresh.authority();
  const session = accountSession(pending.session);
  const recovery = {
    session,
    signal,
    port: {
      runtime: () => Promise.resolve(runtime),
      operate: (_: unknown, payload: Record<string, unknown>) =>
        clients.fresh.request(payload),
      directory: () => Promise.resolve(pending.events.at(-1) ?? null),
    },
  };
  const refused = await restoreMessaging({
    ...recovery,
    code: 'A'.repeat(43),
  }).then(
    () => false,
    () => true,
  );
  expect(refused, 'An incorrect code restored protected messaging.');
  await restoreMessaging({ ...recovery, code });
  await clients.fresh.approve();
  const authority = await clients.fresh.authority();
  const service = new PilotConversations({
    ...port,
    request: (_, payload) => clients.fresh.request(payload),
    publish: (_, wire) => clients.fresh.request(JSON.parse(wire) as unknown),
  });
  const history = await service.read({
    authority,
    peer: bob.session.accountId,
    peerHistory: bob.events,
    before: null,
    signal,
  });
  const texts = history.items
    .filter(({ kind }) => kind === 'text')
    .map(({ text }) => decodeDailyText(text).text);
  expect(
    texts.includes(first) && texts.includes(reply),
    'The recovery code did not restore both sides of the thread.',
  );
  expect(
    history.items.some(
      ({ id, text }) => id === missed.id && text === missed.text,
    ),
    'The recovery code did not open a message this device missed.',
  );
  const sent = await input.bobService.read({
    authority: bob,
    peer: authority.session.accountId,
    peerHistory: authority.events,
    before: null,
    signal,
  });
  expect(
    sent.items.find(({ id }) => id === missed.id)?.received,
    'A message opened with the recovery code was not marked delivered.',
  );
  return { authority, service };
}
