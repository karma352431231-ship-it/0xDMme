import { AccountError, object } from '../../src/shared/account/index.ts';
import { groupEvent, groupEventHash } from '../../src/shared/groups/index.ts';
import type { GroupEvent } from '../../src/shared/groups/index.ts';
import type { VaultAuthority } from '../../src/client/vault-authority/index.ts';
import type { OpenMlsBindings } from '../../src/client/openmls-pilot/bindings.ts';
import { ensureGroupArchiveEpoch } from '../../src/client/openmls-pilot/group-archive-client.ts';
import { advanceGroupAdmission } from '../../src/client/openmls-pilot/group-session-publication.ts';
import { synchronizeGroupSession } from '../../src/client/openmls-pilot/group-session-sync.ts';
import { sendProtectedGroupText } from '../../src/client/openmls-pilot/group-conversation-send.ts';
import { readProtectedGroupText } from '../../src/client/openmls-pilot/group-conversation-read.ts';
import type { GroupSessionSyncInput } from '../../src/client/openmls-pilot/group-session-sync.ts';
import {
  PilotConversations,
  PilotGroups,
} from '../../src/client/openmls-pilot/index.ts';
import {
  composeGroup,
  composeGroupOnce,
  sendGroupPending,
} from '../../src/client/groups/outbox.ts';
import { GroupCache, groupCacheScope } from '../../src/client/groups/cache.ts';
import { groupAttachmentApi } from '../../src/client/groups/media.ts';
import { downloadAttachment } from '../../src/client/attachments/index.ts';
import { attachmentContent } from '../../src/shared/attachments/index.ts';
import { groupQuota } from '../../src/shared/group-quota/index.ts';
import { readGroupPage } from '../../src/client/groups/reader.ts';
import {
  encodeProtectedGroupContent,
  decodeProtectedGroupContent,
} from '../../src/client/groups/protected-content.ts';
import { PeerIdentity } from '../../src/client/peer-identity/index.ts';
import { VaultSync } from '../../src/client/vault-sync/index.ts';
import { decodeDailyText } from '../../src/shared/daily/index.ts';
import type { VaultAccess } from '../../src/client/vault-authority/index.ts';

function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

interface GroupBrowserActor {
  authority: VaultAuthority;
  request: (input: unknown) => Promise<unknown>;
  groupApi: (
    operation: string,
    payload: Record<string, unknown>,
  ) => Promise<unknown>;
}

interface GroupBrowserContext {
  events: GroupEvent[];
  runtime: OpenMlsBindings;
  alice: GroupBrowserActor;
  bob: GroupBrowserActor;
}

async function operationContexts(input: GroupBrowserContext) {
  const { events, runtime, alice, bob } = input;
  const group = events.at(-1);
  expect(group, 'The browser group fixture is missing.');
  const verified = new Map(
    await Promise.all(
      events.map(
        async (event) => [await groupEventHash(event), event] as const,
      ),
    ),
  );
  const directoryEvents = new Map([
    [alice.authority.session.accountId, alice.authority.events],
    [bob.authority.session.accountId, bob.authority.events],
  ]);
  function context(actor: GroupBrowserActor): GroupSessionSyncInput {
    return {
      runtime,
      group: group!,
      local: actor.authority.session,
      request: (operation, payload) =>
        actor.request({
          operation,
          directory: actor.authority.directory,
          ...payload,
        }),
      history: (accountId) => {
        const history = directoryEvents.get(accountId);
        expect(history, 'The browser group directory is missing.');
        return Promise.resolve(history);
      },
      groupAt: (head) => {
        const event = verified.get(head);
        expect(event, 'The browser group membership event is missing.');
        return Promise.resolve(event);
      },
    };
  }
  return { alice: context(alice), bob: context(bob) };
}

export function browserGroupEvents(raw: unknown): GroupEvent[] {
  expect(
    Array.isArray(raw) && raw.length > 0,
    'The browser group history is invalid.',
  );
  return raw.map(groupEvent);
}

function body(text: string): string {
  return encodeProtectedGroupContent(text, {
    sentAt: Date.now(),
    contentFormat: 'daily',
  });
}

function plainGroupText(text: string | null): string | null {
  return text === null ? null : decodeProtectedGroupContent(text).text;
}

function loseAcceptedResponse(input: GroupSessionSyncInput, operation: string) {
  let accepted = false;
  return {
    port: {
      ...input,
      async request(name: string, payload: Record<string, unknown>) {
        const value = await input.request(name, payload);
        if (name === operation && !accepted) {
          accepted = true;
          throw new Error('Synthetic group response interruption.');
        }
        return value;
      },
    },
    async interrupted(work: Promise<unknown>) {
      await work.then(
        () => {
          throw new Error('The synthetic group response was not interrupted.');
        },
        (error: unknown) =>
          expect(
            accepted &&
              error instanceof Error &&
              error.message === 'Synthetic group response interruption.',
            'The group upload failed before acceptance.',
          ),
      );
    },
  };
}

async function refuseUnauthorizedGroupEdit(
  bob: GroupSessionSyncInput,
  target: { id: string; hash: string; author: string },
) {
  await sendProtectedGroupText({
    ...bob,
    id: crypto.randomUUID(),
    text: 'Unauthorized synthetic edit',
    header: { kind: 'text', relation: { ...target, type: 'edit' } },
  }).then(
    () => {
      throw new Error('The protected group admitted an unauthorized edit.');
    },
    (error: unknown) =>
      expect(
        error instanceof AccountError && error.status === 403,
        'The unauthorized edit failed for an unexpected reason.',
      ),
  );
}

async function establishBrowserGroup(
  alice: GroupSessionSyncInput,
  bob: GroupSessionSyncInput,
) {
  const opening = await advanceGroupAdmission(alice);
  expect(
    opening.stage && !opening.pending,
    'The application did not establish the group MLS session.',
  );
  expect(
    (await synchronizeGroupSession(bob)).stage?.id === opening.stage.id,
    'The recipient did not join the application group.',
  );
  const interruptedArchive = loseAcceptedResponse(
    alice,
    'group-pilot-archive-confirm',
  );
  await interruptedArchive.interrupted(
    ensureGroupArchiveEpoch(interruptedArchive.port),
  );
  const epoch = await ensureGroupArchiveEpoch(alice);
  expect(
    epoch.scope.groupId === alice.group.groupId,
    'The application did not restore its signed archive epoch.',
  );
}

export async function verifyBrowserGroupConversation(
  input: GroupBrowserContext,
) {
  const { alice, bob } = await operationContexts(input);
  await establishBrowserGroup(alice, bob);
  const first = {
    id: crypto.randomUUID(),
    text: 'Synthetic group message from Alice',
  };
  const interrupted = loseAcceptedResponse(
    alice,
    'group-pilot-archive-history-confirm',
  );
  await interrupted.interrupted(
    sendProtectedGroupText({
      ...interrupted.port,
      ...first,
      text: body(first.text),
      header: { kind: 'text' },
    }),
  );
  const accepted = await sendProtectedGroupText({
    ...alice,
    ...first,
    text: body(first.text),
    header: { kind: 'text' },
  });
  expect(accepted.live, 'The first application group message did not use MLS.');
  const acknowledged = await sendProtectedGroupText({
    ...alice,
    ...first,
    text: body(first.text),
    header: { kind: 'text' },
  });
  expect(
    acknowledged.hash === accepted.hash && acknowledged.live,
    'A confirmed group draft was encrypted again after local cleanup.',
  );

  const incoming = await readProtectedGroupText({ ...bob, before: null });
  expect(
    incoming.items.length === 1 &&
      incoming.items[0]?.id === first.id &&
      plainGroupText(incoming.items[0]?.text ?? null) === first.text &&
      incoming.items[0]?.live,
    'The member did not open the exact MLS group message.',
  );
  await refuseUnauthorizedGroupEdit(bob, {
    id: first.id,
    hash: accepted.hash,
    author: alice.local.accountId,
  });
  const reply = {
    id: crypto.randomUUID(),
    text: 'Synthetic group reply from Bob',
  };
  expect(
    (
      await sendProtectedGroupText({
        ...bob,
        ...reply,
        text: body(reply.text),
        header: { kind: 'text' },
      })
    ).live,
    'The group reply did not use MLS.',
  );
  const displayed = await readProtectedGroupText({ ...alice, before: null });
  expect(
    displayed.items.some(
      ({ id, text, live }) =>
        id === reply.id && plainGroupText(text) === reply.text && live,
    ),
    'The group reply did not open in the sender.',
  );
  const once = await verifyStandardGroupOutbox(input);
  return { first, reply, ...once };
}

export async function verifyLinkedGroupHistory(
  input: GroupBrowserContext & {
    first: { id: string; text: string };
    reply: { id: string; text: string };
    linkedOnce: { id: string; text: string };
  },
) {
  const { alice } = await operationContexts(input);
  const history = await readProtectedGroupText({ ...alice, before: null });
  expect(
    [input.first, input.reply].every((message) =>
      history.items.some(
        ({ id, text }) =>
          id === message.id && plainGroupText(text) === message.text,
      ),
    ),
    'QR linked device could not read the historical group epoch.',
  );
  await verifyRecoveredOnce(
    { ...input, once: input.linkedOnce },
    history.items,
  );
}

export async function verifyRecoveredBrowserGroup(
  input: GroupBrowserContext & {
    first: { id: string; text: string };
    reply: { id: string; text: string };
    once: { id: string; text: string };
  },
) {
  const { alice: restored, bob } = await operationContexts(input);
  const history = await readProtectedGroupText({ ...restored, before: null });
  expect(
    [input.first, input.reply].every((message) =>
      history.items.some(
        ({ id, text }) =>
          id === message.id && plainGroupText(text) === message.text,
      ),
    ),
    'The independent recovery code did not restore the group history.',
  );
  await verifyRecoveredOnce(input, history.items);
  const archiveOnly = {
    id: crypto.randomUUID(),
    text: 'Synthetic message while the recovered device is outside MLS',
  };
  const archived = await sendProtectedGroupText({
    ...restored,
    ...archiveOnly,
    text: body(archiveOnly.text),
    header: { kind: 'text' },
  });
  expect(!archived.live, 'The recovered device used a retired MLS session.');
  const repeated = await sendProtectedGroupText({
    ...restored,
    ...archiveOnly,
    text: body(archiveOnly.text),
    header: { kind: 'text' },
  });
  expect(
    repeated.hash === archived.hash && !repeated.live,
    'A confirmed archive-only group draft was encrypted again.',
  );
  const removal = await advanceGroupAdmission(bob);
  expect(
    removal.stage?.manifest.sequence === 2,
    'The revoked device was not removed from the existing group session.',
  );
  const replacement = await advanceGroupAdmission(bob);
  expect(
    replacement.stage?.manifest.sequence === 3,
    'The recovered device was not added to the existing group session.',
  );
  expect(
    (await synchronizeGroupSession(restored)).stage?.id ===
      replacement.stage.id,
    'The recovered device did not join the renewed session.',
  );
  const newMessage = {
    id: crypto.randomUUID(),
    text: 'Synthetic renewed group message',
  };
  expect(
    (
      await sendProtectedGroupText({
        ...restored,
        ...newMessage,
        text: body(newMessage.text),
        header: { kind: 'text' },
      })
    ).live,
    'The recovered device could not send through the renewed group.',
  );
  const received = await readProtectedGroupText({ ...bob, before: null });
  expect(
    received.items.some(
      ({ id, text, live }) =>
        id === archiveOnly.id &&
        plainGroupText(text) === archiveOnly.text &&
        !live,
    ),
    'The surviving device did not open the archive-only message.',
  );

  expect(
    received.items.some(
      ({ id, text, live }) =>
        id === newMessage.id &&
        plainGroupText(text) === newMessage.text &&
        live,
    ),
    'The surviving device did not open the renewed protected group message.',
  );
}

async function localGroupActor(actor: GroupBrowserActor, events: GroupEvent[]) {
  const key = await crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
  const authority: VaultAuthority = {
    ...actor.authority,
    key: () => Promise.resolve(key),
  };
  const access: VaultAccess = {
    withVault: (_offline, work) => work(authority),
    withLocalVault: (_locator, work) => work(authority),
  };
  const group = events.at(-1);
  expect(group, 'The synthetic group history is missing.');
  const cache = new GroupCache(authority, group.groupId);
  for (const event of events) await cache.preserve(event);
  return {
    authority,
    group: { state: group, head: await groupEventHash(group) },
    identities: new PeerIdentity(new VaultSync(access)),
    api: actor.groupApi,
  };
}

/** Exercise the application's existing encrypted draft, index and display contracts. */
function groupBrowserService(input: GroupBrowserContext) {
  const accounts = new Map(
    [input.alice, input.bob].map((actor) => [
      actor.authority.session.deviceId,
      actor,
    ]),
  );
  const port = {
    runtime: () => Promise.resolve(input.runtime),
    request: (authority: VaultAuthority, payload: Record<string, unknown>) =>
      accounts.get(authority.session.deviceId)!.request(payload),
    publish: (authority: VaultAuthority, wire: string) =>
      accounts.get(authority.session.deviceId)!.request(JSON.parse(wire)),
  };
  const devices = new PilotConversations(port);
  const protectedGroups = new PilotGroups(port, devices);
  return { protectedGroups, devices };
}

async function verifyStandardGroupOutbox(input: GroupBrowserContext) {
  const { protectedGroups, devices } = groupBrowserService(input);
  const alice = await localGroupActor(input.alice, input.events);
  const bob = await localGroupActor(input.bob, input.events);
  try {
    const text = 'Synthetic normal group composer message';
    const id = await composeGroup({
      authority: alice.authority,
      groupId: alice.group.state.groupId,
      text,
      selection: null,
      contentFormat: 'daily',
    });
    await sendGroupPending({ ...alice, protectedGroups });
    const raw = await bob.api('group-message-page', {
      groupId: bob.group.state.groupId,
      head: bob.group.head,
      after: 0,
    });
    const page = await readGroupPage({ ...bob, protectedGroups }, raw);
    expect(
      page.views.some(
        (item) =>
          item.id === id &&
          item.text === text &&
          item.contentFormat === 'daily' &&
          item.sentAt,
      ),
      'The normal group history did not open the protected outbox message.',
    );
    expect(
      page.receipts.some((receipt) => receipt.id === id),
      'The normal group reader did not produce its delivery receipt.',
    );
    await verifyGroupAttachment({ alice, bob, protectedGroups });
    return await verifyGroupOnceOutbox({ alice, bob, protectedGroups });
  } finally {
    protectedGroups.clear();
    devices.clear();
  }
}

type LocalGroupActor = Awaited<ReturnType<typeof localGroupActor>>;

async function verifyGroupAttachment(input: {
  alice: LocalGroupActor;
  bob: LocalGroupActor;
  protectedGroups: PilotGroups;
}) {
  const { alice, bob, protectedGroups } = input;
  const bytes = Uint8Array.of(142, 51, 0, 255, 12);
  const id = await composeGroup({
    authority: alice.authority,
    groupId: alice.group.state.groupId,
    text: 'Synthetic protected group file',
    selection: {
      name: 'group.bin',
      type: 'application/octet-stream',
      image: false,
      bytes,
      thumbnail: null,
    },
  });
  const cache = new GroupCache(alice.authority, alice.group.state.groupId);
  const name = `outbox:${id}`;
  const saved = await cache.get(name);
  expect(saved, 'The attachment outbox draft is missing.');
  let reservations = 0;
  const api = (operation: string, data: Record<string, unknown>) => {
    if (operation === 'group-attachment-reserve') reservations++;
    return alice.api(operation, data);
  };
  await sendGroupPending({ ...alice, protectedGroups, api });
  await cache.put(name, saved);
  await sendGroupPending({ ...alice, protectedGroups, api });
  expect(
    reservations === 1,
    'An accepted protected attachment was reserved again after outbox recovery.',
  );
  const raw = await bob.api('group-message-page', {
    groupId: bob.group.state.groupId,
    head: bob.group.head,
    after: 0,
  });
  const page = await readGroupPage({ ...bob, protectedGroups }, raw);
  const view = page.views.find((item) => item.id === id);
  expect(
    view?.kind === 'attachment',
    'The protected attachment is missing from the group reader.',
  );
  const content = attachmentContent(JSON.parse(view.text));
  const opened = await downloadAttachment({
    account: groupCacheScope(
      bob.authority.session.accountId,
      bob.group.state.groupId,
    ),
    message: id,
    file: content.file,
    thumbnail: false,
    image: false,
    api: groupAttachmentApi(bob.group, bob.api),
    snapshot: null,
    guard: () => {},
    budget: groupQuota,
  });
  expect(
    opened.length === bytes.length &&
      opened.every((byte, i) => byte === bytes[i]),
    'The protected group file differs from the original.',
  );
}

async function queueOnce(
  actor: LocalGroupActor,
  protectedGroups: PilotGroups,
  text: string,
) {
  const id = crypto.randomUUID();
  await composeGroupOnce({
    authority: actor.authority,
    groupId: actor.group.state.groupId,
    id,
    text,
    selection: null,
    createdAt: Date.now(),
  });
  await sendGroupPending({ ...actor, protectedGroups });
  return { id, text };
}

async function oncePlaceholder(
  actor: LocalGroupActor,
  protectedGroups: PilotGroups,
  id: string,
) {
  const raw = await actor.api('group-message-page', {
    groupId: actor.group.state.groupId,
    head: actor.group.head,
    after: 0,
  });
  const page = await readGroupPage({ ...actor, protectedGroups }, raw);
  const view = page.views.find((item) => item.id === id);
  expect(
    view,
    'The protected view-once message did not enter the normal reader.',
  );
  const daily = decodeDailyText(view.text);
  expect(
    daily.text === '' && daily.viewOnce,
    'The recoverable group message contains the view-once body.',
  );
  return daily.viewOnce;
}

async function verifyGroupOnceOutbox(input: {
  alice: LocalGroupActor;
  bob: LocalGroupActor;
  protectedGroups: PilotGroups;
}) {
  const { alice, bob, protectedGroups } = input;
  const message = await queueOnce(
    alice,
    protectedGroups,
    'Synthetic ephemeral body for Bob',
  );
  const metadata = await oncePlaceholder(bob, protectedGroups, message.id);
  const request = {
    scope: 'group',
    peer: bob.group.state.groupId,
    id: message.id,
    hash: metadata.hash,
  };
  await bob.api('view-once-open', request).then(
    () => {
      throw new Error('A browser opened a mobile-only group message.');
    },
    (error: unknown) =>
      expect(
        error instanceof AccountError && error.status === 403,
        'The mobile-only group message returned an unexpected result.',
      ),
  );
  const status = object(await bob.api('view-once-status', request));
  const open = () =>
    protectedGroups.openOnce({
      local: bob.authority.session,
      id: message.id,
      group: bob.group.state.groupId,
      sender: alice.authority.session.accountId,
      metadata,
      status,
      open: () => bob.api('view-once-open-installed', request),
    });
  const results = await Promise.allSettled([open(), open()]);
  expect(
    results.filter(
      (result) =>
        result.status === 'fulfilled' && result.value.text === message.text,
    ).length === 1,
    'The same protected group delivery opened twice or failed.',
  );
  expect(
    results.filter(
      (result) =>
        result.status === 'rejected' &&
        result.reason instanceof AccountError &&
        result.reason.status === 410,
    ).length === 1,
    'A repeated protected group delivery was not rejected.',
  );
  const once = await queueOnce(
    bob,
    protectedGroups,
    'Synthetic ephemeral body for recovered Alice',
  );
  const linkedOnce = await queueOnce(
    bob,
    protectedGroups,
    'Synthetic ephemeral body for QR Alice',
  );
  return { once, linkedOnce };
}

async function verifyRecoveredOnce(
  input: GroupBrowserContext & { once: { id: string; text: string } },
  history: { id: string; text: string | null }[],
) {
  const saved = history.find(({ id }) => id === input.once.id);
  expect(
    saved?.text,
    'The recovered group history is missing its view-once placeholder.',
  );
  const daily = decodeDailyText(plainGroupText(saved.text)!);
  expect(
    daily.text === '' && daily.viewOnce,
    'The protected history contained the ephemeral content.',
  );
  const { protectedGroups, devices } = groupBrowserService(input);
  try {
    const group = input.events.at(-1)!;
    const request = {
      scope: 'group',
      peer: group.groupId,
      id: input.once.id,
      hash: daily.viewOnce.hash,
    };
    const status = object(
      await input.alice.groupApi('view-once-status', request),
    );
    const content = await protectedGroups.openOnce({
      local: input.alice.authority.session,
      authority: input.alice.authority,
      id: input.once.id,
      group: group.groupId,
      sender: input.bob.authority.session.accountId,
      metadata: daily.viewOnce,
      status,
      open: () => input.alice.groupApi('view-once-open-installed', request),
    });
    expect(
      content.text === input.once.text,
      'The authorized recovered account did not open its unconsumed view-once message.',
    );
  } finally {
    protectedGroups.clear();
    devices.clear();
  }
}
