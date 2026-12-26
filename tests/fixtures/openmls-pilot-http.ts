import { ProtectedStatusEncryption } from '../../src/client/openmls-pilot/status.ts';
import {
  protectedStatusGrantContext,
  statusEnvelope,
} from '../../src/shared/status/index.ts';
import type { StatusEnvelope } from '../../src/shared/status/index.ts';
import type { VaultAuthority } from '../../src/client/vault-authority/index.ts';
import { vaultQuota } from '../../src/shared/vault/index.ts';
import { StatusService } from '../../src/server/status/index.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runOpenMlsChrome } from './openmls-chrome.ts';
import { Wallet } from 'ethers';
import pg from 'pg';
import {
  createIdentity,
  createRecovery,
  newSecret,
} from '../../src/client/device-keys/index.ts';
import {
  freshKeyring,
  prepareEvent,
  remainingIdentities,
} from '../../src/client/device-operations/index.ts';
import {
  archiveConversationText,
  archiveDirectText,
  readDirectArchive,
} from '../../src/client/openmls-pilot/archive.ts';
import {
  archiveSeedSize,
  createRecoveryMaterial,
  eraseRecoveryMaterial,
  makeRecoveryCapsule,
  recoverDirectHistory,
  recoveryStatement,
  sealRecoveryCapsule,
  withOpenedRecovery,
  withRecoveryIdentity,
} from '../../src/client/openmls-pilot/recovery.ts';
import type { OpenMlsBindings } from '../../src/client/openmls-pilot/bindings.ts';
import { verifyGroupMaterial } from '../../src/client/openmls-pilot/group-material.ts';
import { verifyGroupPublisher } from '../../src/client/openmls-pilot/group-publisher.ts';
import {
  prepareGroupStage,
  readGroupStage,
  uploadGroupStage,
} from '../../src/client/openmls-pilot/group-stage.ts';
import type {
  GroupStageObjects,
  GroupStagePort,
  PreparedGroupStage,
} from '../../src/client/openmls-pilot/group-stage.ts';
import {
  importTreeKey,
  sealGroupTree,
} from '../../src/client/openmls-pilot/group-tree.ts';
import { joinProtectedTree } from '../../src/client/openmls-pilot/group-tree-join.ts';
import {
  prepareGroupArchiveEpoch,
  openGroupArchiveEpoch,
} from '../../src/client/openmls-pilot/group-archive-epoch.ts';
import {
  prepareGroupHistoryCopy,
  openGroupHistoryCopy,
  openLiveGroupHistoryCopy,
} from '../../src/client/openmls-pilot/group-archive-message.ts';
import type { GroupArchiveRecipient } from '../../src/shared/openmls-pilot/group-archive.ts';
import { groupTextBytes } from '../../src/shared/group-messages/index.ts';
import {
  readGroupArchiveParticipants,
  uploadGroupArchive,
} from '../../src/client/openmls-pilot/group-archive-transport.ts';
import {
  readGroupHistoryCopy,
  uploadGroupHistoryCopy,
} from '../../src/client/openmls-pilot/group-history-transport.ts';
import { groupTreeContext } from '../../src/shared/openmls-pilot/group-tree.ts';
import {
  prepareGroupMembershipChange,
  readGroupMembershipRoster,
} from '../../src/client/openmls-pilot/group-membership.ts';
import type { GroupTreeScope } from '../../src/shared/openmls-pilot/group-tree.ts';
import { groupContentQuota } from '../../src/shared/group-quota/index.ts';
import { openProtectedMedia } from '../../src/client/openmls-pilot/media.ts';
import { bindPilotDevice } from '../../src/client/openmls-pilot/device-binding.ts';
import { readLiveConversation } from '../../src/client/openmls-pilot/live-delivery.ts';
import type { LiveConversationSession } from '../../src/client/openmls-pilot/live-delivery.ts';
import { liveRosterMember } from '../../src/shared/openmls-pilot/live-delivery.ts';
import {
  decryptDirectText,
  decryptFirstText,
  directScope,
  encryptDirectText,
  encryptFirstText,
} from '../../src/client/openmls-pilot/direct.ts';
import {
  bindPilotArchive,
  prepareProtectedText,
  readProtectedDelivery,
} from '../../src/client/openmls-pilot/protected-delivery.ts';
import type {
  RecoveryAuthority,
  RecoveryCapsule,
  RecoveryMaterial,
} from '../../src/client/openmls-pilot/recovery.ts';
import {
  decodePilotArchive,
  decodePilotDelivery,
  decodePilotMessage,
  encodePilotDelivery,
} from '../../src/client/openmls-pilot/transport.ts';
import {
  AccountService,
  createAccountHandler,
} from '../../src/server/account/index.ts';
import { Database } from '../../src/server/database/index.ts';
import { AttachmentService } from '../../src/server/attachments/index.ts';
import { GroupMediaService } from '../../src/server/groups/media.ts';
import { SocialDmService } from '../../src/server/social-dm/index.ts';
import { ObjectStore } from '../../src/server/object-store/index.ts';
import {
  groupConsentProof,
  groupEventHash,
  groupEventProof,
} from '../../src/shared/groups/index.ts';
import type {
  GroupConsent,
  GroupEvent,
} from '../../src/shared/groups/index.ts';
import { ContactService } from '../../src/server/contacts/index.ts';
import { DeviceService } from '../../src/server/devices/index.ts';
import {
  createProtectedMessaging,
  everyAccount,
} from '../../src/server/openmls-pilot/index.ts';
import {
  deliveryStatement,
  LabRoster,
  openLabDelivery,
  pilotPacket,
  pilotPublicationHash,
} from './openmls-lab-delivery.ts';
import type { PilotPublication } from './openmls-lab-delivery.ts';
import { PilotStore } from '../../src/server/openmls-pilot/store.ts';
import type { StoredCapsule } from '../../src/server/openmls-pilot/store.ts';
import { recoveryCodeStatement } from '../../src/shared/openmls-pilot/recovery-code.ts';
import {
  AccountError,
  accountSession,
  base64,
  encode,
  object,
  uuid,
} from '../../src/shared/account/index.ts';
import type { AccountSession } from '../../src/shared/account/index.ts';
import {
  attachmentContent,
  chatFileLimit,
} from '../../src/shared/attachments/index.ts';
import type { AttachmentContent } from '../../src/shared/attachments/index.ts';
import { bytesHash, integer } from '../../src/shared/vault/index.ts';
import { messageBody, messageProof } from '../../src/shared/messages/index.ts';
import type { MessagePacket } from '../../src/shared/messages/index.ts';
import { archiveAccess } from '../../src/shared/openmls-pilot/archive-access.ts';
import { contactBody } from '../../src/shared/contacts/index.ts';
import { verifyPilotDeviceBinding } from '../../src/shared/openmls-pilot/device-binding.ts';
import {
  enrollmentBody,
  enrollmentMac,
  verifyEnrollmentMac,
} from '../../src/shared/device-enrollment/index.ts';
import {
  canonical,
  digest,
  eventHash,
  fingerprint,
  linkProof,
  sign,
  verify,
} from '../../src/shared/devices/index.ts';
import {
  pilotPath,
  pilotLargePath,
  pilotBodyLimit,
  pilotLargeBodyLimit,
  pilotPublicKeyBytes,
} from '../../src/shared/openmls-pilot/index.ts';
import type {
  ConversationScope,
  EncodedArchive,
  PilotPacket,
} from '../../src/shared/openmls-pilot/index.ts';
import {
  protectedDelivery,
  protectedDeliveryHash,
  protectedDeliveryStatement,
} from '../../src/shared/openmls-pilot/protected-delivery.ts';
import type { DirectoryEvent } from '../../src/shared/devices/index.ts';
import type {
  ProtectedManifest,
  ProtectedPublication,
} from '../../src/shared/openmls-pilot/protected-delivery.ts';
import { memberIdentity } from '../../src/client/openmls-pilot/member-identity.ts';

const scratch = new URL('../../.local/openmls-pilot/', import.meta.url);
const bindings = new URL('assets/openmls-pilot.js', scratch);
export const runtime = (await import(bindings.href)) as OpenMlsBindings & {
  default(input: { module_or_path: Uint8Array<ArrayBuffer> }): Promise<unknown>;
};
await runtime.default({
  module_or_path: Uint8Array.from(
    await readFile(new URL('assets/openmls-pilot_bg.wasm', scratch)),
  ),
});

const socket = process.env['OPENMLS_PILOT_DB_SOCKET'];
assert.match(socket ?? '', /^\/private\/tmp\/pq-openmls-http\.[A-Za-z0-9]+$/u);
const connection = new URL('postgresql://pq_lab@localhost/postgres');
connection.searchParams.set('host', socket ?? '');
connection.searchParams.set('port', '55473');

const text =
  'Synthetic direct text persisted by the 0xDMme experimental HTTP route.';
type TestWallet = ReturnType<typeof Wallet.createRandom>;

class HttpFailure extends Error {
  readonly status: number;
  constructor(status: number, text: unknown) {
    super(typeof text === 'string' ? text : 'Experimental HTTP request failed');
    this.status = status;
  }
}

function browserSession(origin: string) {
  const cookies = new Map<string, string>();
  let csrf = '';
  async function post(path: string, input: unknown): Promise<unknown> {
    const response = await fetch(new URL(path, origin), {
      method: 'POST',
      headers: {
        origin,
        'content-type': 'application/json',
        'x-hash-talk-csrf': csrf,
        cookie: [...cookies.values()].join('; '),
      },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(8000),
    });
    for (const set of response.headers.getSetCookie()) {
      const pair = set.split(';')[0];
      if (pair) cookies.set(pair.split('=')[0] ?? '', pair);
    }
    const data: unknown = await response.json();
    if (!response.ok)
      throw new HttpFailure(response.status, object(data)['error']);
    return data;
  }
  return {
    post,
    operate: (input: unknown) =>
      post(
        JSON.stringify(input).length > pilotBodyLimit
          ? pilotLargePath
          : pilotPath,
        input,
      ),
    async join(input: unknown): Promise<AccountSession> {
      const session = accountSession(
        await post('/api/account/enrollment-join', input),
      );
      csrf = session.csrf;
      return session;
    },
    async login(
      wallet: TestWallet,
      deviceId: string = crypto.randomUUID(),
    ): Promise<AccountSession> {
      const challenge = object(
        await post('/api/account/challenge', {
          address: wallet.address,
          ecosystem: 'evm',
          chainId: 1,
          deviceId,
        }),
      );
      const message = challenge['message'];
      assert.equal(typeof message, 'string');
      const session = accountSession(
        await post('/api/account/login', {
          id: uuid(challenge['id']),
          signature: await wallet.signMessage(String(message)),
        }),
      );
      csrf = session.csrf;
      assert.equal(session.walletConfirmed, true);
      return session;
    },
  };
}

async function actor(origin: string, wallet: TestWallet, deviceId?: string) {
  const client = browserSession(origin);
  return pilotActor(client, await client.login(wallet, deviceId));
}

function pilotActor(
  client: ReturnType<typeof browserSession>,
  session: AccountSession,
) {
  const device = new runtime.DirectDevice(memberIdentity(session));
  return {
    client,
    session,
    device,
    participant: {
      accountId: session.accountId,
      deviceId: session.deviceId,
      signingKey: device.signing_key(),
    },
  };
}

type Actor = Awaited<ReturnType<typeof actor>>;

async function authorizeDirectory(owner: Actor) {
  const { session } = owner;
  const identity = await createIdentity(
    session.deviceId,
    'Synthetic OpenMLS participant',
  );
  const recovery = await createRecovery(session.accountId, newSecret());
  const ring = freshKeyring(session.accountId);
  const event = await prepareEvent({
    accountId: session.accountId,
    previous: null,
    kind: 'initialize',
    signer: 'recovery',
    signing: recovery.signing,
    root: recovery.root,
    identities: [identity.public],
    ring,
    profile: null,
  });
  await owner.client.post('/api/account/devices/commit', {
    event,
    profile: null,
  });
  return {
    ...owner,
    identity,
    recovery,
    ring,
    event,
    directory: await eventHash(event),
  };
}

type AuthorizedActor = Awaited<ReturnType<typeof authorizeDirectory>>;

function randomLinkToken(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString(
    'hex',
  );
}

async function linkDirectory(
  origin: string,
  source: AuthorizedActor,
): Promise<AuthorizedActor> {
  const { accountId, deviceId } = source.session;
  const token = randomLinkToken();
  const payload = {
    id: crypto.randomUUID(),
    codeHash: await digest(token),
    root: await digest(canonical(source.event.root)),
    head: source.directory,
    expiresAt: new Date(Date.now() + 300_000).toISOString(),
  };
  await source.client.post('/api/account/devices/enrollment-create', {
    ...payload,
    signature: await sign(
      source.identity.signing,
      enrollmentBody(accountId, deviceId, payload),
    ),
  });
  const identity = await createIdentity(
    crypto.randomUUID(),
    'Synthetic OpenMLS QR-linked device',
  );
  const code = {
    version: 1 as const,
    accountId,
    id: crypto.randomUUID(),
    nonce: randomLinkToken(),
    expiresAt: payload.expiresAt,
    device: identity.public,
  };
  const proof = await enrollmentMac(token, code);
  const client = browserSession(origin);
  const session = await client.join({
    id: payload.id,
    codeHash: payload.codeHash,
    code,
    proof,
    signature: await sign(identity.signing, linkProof(code)),
  });
  assert.equal(session.walletConfirmed, false);
  const pending = await source.client.post(
    '/api/account/devices/enrollment-pending',
    { id: payload.id },
  );
  assert.ok(pending);
  await verifyEnrollmentMac(token, code, proof);
  const event = await prepareEvent({
    accountId,
    previous: source.event,
    kind: 'link',
    signer: deviceId,
    signing: source.identity.signing,
    root: source.recovery.root,
    identities: [source.identity.public, identity.public],
    ring: source.ring,
    linkId: code.id,
    profile: null,
  });
  await source.client.post('/api/account/devices/commit', {
    event,
    profile: null,
  });
  await assert.rejects(client.operate({ operation: 'start-recovery' }), {
    status: 403,
    message: 'Confirm your wallet in this session to perform this action.',
  });
  return {
    ...pilotActor(client, session),
    identity,
    recovery: source.recovery,
    ring: source.ring,
    event,
    directory: await eventHash(event),
  };
}

async function contact(
  user: AuthorizedActor,
  operation: string,
  payload: Record<string, unknown> = {},
): Promise<unknown> {
  const proof = { directory: user.directory, payload };
  const signature = await sign(
    user.identity.signing,
    contactBody(
      user.session.accountId,
      user.session.deviceId,
      operation,
      proof,
    ),
  );
  return user.client.post(`/api/account/contacts/${operation}`, {
    ...proof,
    signature,
  });
}

async function changeContact(
  user: AuthorizedActor,
  operation: string,
  data: Record<string, unknown>,
): Promise<void> {
  const state = object(await contact(user, 'state'));
  assert.equal(typeof state['revision'], 'number');
  await contact(user, operation, { ...data, revision: state['revision'] });
}

function requestConsent(
  alice: AuthorizedActor,
  bob: AuthorizedActor,
): Promise<void> {
  return changeContact(alice, 'request', {
    target: bob.session.accountId,
    invite: null,
  });
}

function acceptConsent(
  alice: AuthorizedActor,
  bob: AuthorizedActor,
): Promise<void> {
  return changeContact(bob, 'respond', {
    target: alice.session.accountId,
    accept: true,
  });
}

function setBlocked(
  alice: AuthorizedActor,
  bob: AuthorizedActor,
  blocked: boolean,
): Promise<void> {
  return changeContact(alice, 'block', {
    wallet: { ecosystem: bob.session.ecosystem, address: bob.session.address },
    blocked,
  });
}

async function signedPublication(alice: Actor, publication: PilotPublication) {
  const hash = await pilotPublicationHash(publication);
  const signature = encode(
    alice.device.sign_statement(deliveryStatement(hash)),
  );
  return { request: { operation: 'publish', publication, signature }, hash };
}

function readDelivery(user: AuthorizedActor, id: string): Promise<unknown> {
  return user.client.operate({
    operation: 'delivery',
    id,
    directory: user.directory,
  });
}

function encodedCapsule(capsule: RecoveryCapsule): StoredCapsule {
  return {
    reference: capsule.reference,
    ciphertext: encode(capsule.ciphertext),
  };
}

async function provision(
  store: LabRoster,
  owner: Actor,
  credential: Uint8Array<ArrayBuffer>,
) {
  const capsule = await makeRecoveryCapsule({
    runtime,
    accountId: owner.session.accountId,
    credential,
  });
  await store.provision({
    session: owner.session,
    capsule: encodedCapsule(capsule),
    signingKey: encode(owner.participant.signingKey),
  });
  return capsule;
}

async function exerciseDelivery(input: {
  alice: AuthorizedActor;
  bob: AuthorizedActor;
  capsule: RecoveryCapsule;
}): Promise<PilotPublication> {
  const { alice, bob, capsule } = input;
  const scope = directScope(
    crypto.randomUUID(),
    alice.participant,
    bob.participant,
  );
  const delivery = encryptFirstText({
    device: alice.device,
    scope,
    recipient: bob.participant,
    keyPackage: bob.device.key_package(),
    text,
  });
  const archive = await archiveDirectText({
    runtime,
    sender: alice.device,
    recipientKey: base64(capsule.reference.archiveKey, 2048),
    scope,
    text,
  });
  const packet = encodePilotDelivery(delivery, archive);
  const publication = {
    packet,
    senderDirectory: alice.directory,
    recipientDirectory: bob.directory,
  };
  const { request: publish, hash } = await signedPublication(
    alice,
    publication,
  );
  await assert.rejects(bob.client.operate(publish), {
    status: 403,
    message: 'Experimental sender scope mismatch.',
  });
  await assert.rejects(alice.client.operate(publish), {
    status: 404,
    message: 'Contact unavailable for this operation.',
  });
  await changeContact(bob, 'configure', { mode: 'wallet', inviteHash: null });
  await requestConsent(alice, bob);
  await assert.rejects(alice.client.operate(publish), { status: 404 });
  await acceptConsent(alice, bob);
  await assert.rejects(
    alice.client.operate({
      ...publish,
      signature: encode(new Uint8Array(2420)),
    }),
    { status: 403, message: 'Experimental delivery signature rejected.' },
  );
  assert.deepEqual(await alice.client.operate(publish), { hash });
  assert.deepEqual(await alice.client.operate(publish), { hash });
  await assert.rejects(readDelivery(alice, scope.id), { status: 404 });
  await setBlocked(alice, bob, true);
  await assert.rejects(readDelivery(bob, scope.id), { status: 423 });
  await assert.rejects(
    bob.client.operate({ operation: 'archive', id: scope.id }),
    { status: 404 },
  );
  assert.deepEqual(await alice.client.operate(publish), { hash });
  await setBlocked(alice, bob, false);
  await assert.rejects(readDelivery(bob, scope.id), { status: 423 });
  await requestConsent(alice, bob);
  await acceptConsent(alice, bob);
  const fetched = pilotPacket(await readDelivery(bob, scope.id));
  assert.deepEqual(fetched, packet);
  assert.equal(
    decryptFirstText({
      device: bob.device,
      delivery: decodePilotDelivery(fetched),
      sender: alice.participant,
      recipient: bob.participant,
    }),
    text,
  );
  const receipt = {
    operation: 'acknowledge',
    id: scope.id,
    directory: bob.directory,
    hash,
  };
  await assert.rejects(
    bob.client.operate({ ...receipt, hash: await digest('wrong receipt') }),
    { status: 409 },
  );
  assert.deepEqual(await bob.client.operate(receipt), { status: 'received' });
  assert.deepEqual(
    await bob.client.operate({ operation: 'archive', id: scope.id }),
    { scope, archive: packet.archive },
  );
  await setBlocked(alice, bob, true);
  assert.deepEqual(await readDelivery(bob, scope.id), fetched);
  await setBlocked(alice, bob, false);
  await requestConsent(alice, bob);
  await acceptConsent(alice, bob);
  return publication;
}

/** Another installation of the account, authorized only by the wallet. */
async function recoverDirectory(
  origin: string,
  wallet: TestWallet,
  source: AuthorizedActor,
): Promise<AuthorizedActor> {
  const client = browserSession(origin);
  const session = await client.login(wallet);
  const identity = await createIdentity(
    session.deviceId,
    'Synthetic replacement directory device',
  );
  const ring = freshKeyring(session.accountId, source.ring);
  const event = await prepareEvent({
    accountId: session.accountId,
    previous: source.event,
    kind: 'recover',
    signer: 'recovery',
    signing: source.recovery.signing,
    root: source.recovery.root,
    identities: [identity.public],
    ring,
    profile: null,
  });
  await client.post('/api/account/devices/commit', { event, profile: null });
  return {
    ...pilotActor(client, session),
    identity,
    recovery: source.recovery,
    ring,
    event,
    directory: await eventHash(event),
  };
}

async function bindArchiveAccess(
  { client, session, device, identity, directory }: AuthorizedActor,
  seed: Uint8Array<ArrayBuffer>,
): Promise<unknown> {
  const access = await bindPilotArchive({
    runtime,
    authority: {
      session,
      directory,
      sign: (statement) => sign(identity.signing, statement),
    },
    device,
    seed,
  });
  return client.operate({ operation: 'bind-archive', access });
}

async function assertCodeRequired(owner: AuthorizedActor): Promise<void> {
  const seed = crypto.getRandomValues(new Uint8Array(archiveSeedSize));
  try {
    await assert.rejects(bindArchiveAccess(owner, seed), {
      status: 403,
      message: 'Messaging recovery code proof is required.',
    });
  } finally {
    seed.fill(0);
  }
}

async function exerciseDirectoryChange(input: {
  origin: string;
  wallet: TestWallet;
  alice: AuthorizedActor;
  bob: AuthorizedActor;
  publication: PilotPublication;
}): Promise<void> {
  const { origin, wallet, alice, bob, publication } = input;
  const replacement = await recoverDirectory(origin, wallet, bob);
  try {
    await assertCodeRequired(replacement);
  } finally {
    replacement.device.free();
  }
  const packet = {
    ...publication.packet,
    scope: { ...publication.packet.scope, id: crypto.randomUUID() },
  };
  for (const recipientDirectory of [bob.directory, replacement.directory]) {
    const { request } = await signedPublication(alice, {
      ...publication,
      packet,
      recipientDirectory,
    });
    await assert.rejects(alice.client.operate(request), {
      status: 409,
      message: 'Recipient devices changed during sending.',
    });
  }
  await assert.rejects(readDelivery(bob, publication.packet.scope.id), {
    status: 401,
  });
}

async function exerciseRecovery(input: {
  store: PilotStore;
  candidate: Actor;
  alice: Actor;
  packet: { scope: ConversationScope; archive: EncodedArchive };
  capsule: RecoveryCapsule;
  credential: Uint8Array<ArrayBuffer>;
  expectedText?: string;
  historyOperation?: 'protected-history';
}): Promise<void> {
  const {
    store,
    candidate,
    alice,
    packet,
    capsule,
    credential,
    expectedText = text,
    historyOperation = 'archive',
  } = input;
  const { scope } = packet;
  assert.equal(candidate.session.historyAuthorized, false);
  await assert.rejects(
    candidate.client.operate({
      operation: 'delivery',
      id: scope.id,
      directory: await digest('pending device'),
    }),
    { status: 404 },
  );
  const archived = await candidate.client.operate({
    operation: historyOperation,
    id: scope.id,
  });
  assert.deepEqual(archived, { scope, archive: packet.archive });
  const opened = object(
    await candidate.client.operate({ operation: 'start-recovery' }),
  );
  assert.deepEqual(opened['capsule'], encodedCapsule(capsule));
  const stored = opened['capsule'];
  const wrapped = {
    reference: stored.reference,
    ciphertext: base64(stored.ciphertext, 8192),
  };
  let submitted: unknown;
  const authority: RecoveryAuthority = {
    current(accountId, deviceId) {
      assert.equal(accountId, candidate.session.accountId);
      assert.equal(deviceId, candidate.session.deviceId);
      return Promise.resolve({
        reference: wrapped.reference,
        challenge: uuid(opened['challenge']),
      });
    },
    async enroll(body, proof) {
      submitted = {
        operation: 'enroll',
        body,
        identityProof: encode(proof.identity),
        deviceProof: encode(proof.device),
      };
      assert.deepEqual(await candidate.client.operate(submitted), {
        status: 'enrolled',
      });
    },
  };
  const attempt = {
    runtime,
    authority,
    candidate: candidate.participant,
    candidateDevice: candidate.device,
    capsule: wrapped,
    archive: decodePilotArchive(archived.scope, archived.archive),
    scope,
    senderKey: alice.participant.signingKey,
  };
  await assert.rejects(
    recoverDirectHistory({ ...attempt, credential: null }),
    /Independent recovery credential required/u,
  );
  await assert.rejects(
    recoverDirectHistory({
      ...attempt,
      credential,
      candidateDevice: alice.device,
    }),
    /Experimental recovery proof rejected/u,
  );
  await assert.rejects(store.deviceKey(candidate.session), { status: 403 });
  if ('version' in attempt.archive) {
    const archive = {
      ...attempt.archive,
      envelopes: {
        sender: attempt.archive.envelopes.recipient,
        recipient: attempt.archive.envelopes.sender,
      },
    };
    await assert.rejects(
      recoverDirectHistory({ ...attempt, credential, archive }),
      /Experimental archive signature rejected/u,
    );
  }
  assert.equal(
    await recoverDirectHistory({ ...attempt, credential }),
    expectedText,
  );
  assert.equal(
    await store.deviceKey(candidate.session),
    encode(candidate.participant.signingKey),
  );
  await assert.rejects(candidate.client.operate(submitted), { status: 409 });
}

const conversationText =
  'Synthetic continuation with history for both accounts.';

async function exerciseConversationArchive(input: {
  alice: AuthorizedActor;
  bob: AuthorizedActor;
  owner: Actor;
  senderCapsule: RecoveryCapsule;
  recipientCapsule: RecoveryCapsule;
}): Promise<PilotPacket> {
  const { alice, bob, owner, senderCapsule, recipientCapsule } = input;
  const scope = directScope(
    crypto.randomUUID(),
    alice.participant,
    bob.participant,
  );
  const delivery = encryptDirectText({
    device: alice.device,
    scope,
    text: conversationText,
  });
  const archive = await archiveConversationText({
    runtime,
    sender: alice.device,
    scope,
    text: conversationText,
    archiveKeys: {
      sender: base64(senderCapsule.reference.archiveKey, 2048),
      recipient: base64(recipientCapsule.reference.archiveKey, 2048),
    },
  });
  const packet = encodePilotDelivery(delivery, archive);
  const publication = {
    packet,
    senderDirectory: alice.directory,
    recipientDirectory: bob.directory,
  };
  const { request, hash } = await signedPublication(alice, publication);
  await assert.rejects(
    alice.client.operate({
      ...request,
      publication: {
        ...publication,
        packet: { ...packet, archive: { ...packet.archive, version: 3 } },
      },
    }),
    { status: 400 },
  );
  assert.deepEqual(await alice.client.operate(request), { hash });
  const operation = { operation: 'archive', id: scope.id };
  assert.deepEqual(await owner.client.operate(operation), {
    scope,
    archive: packet.archive,
  });
  await assert.rejects(alice.client.operate(operation), { status: 403 });
  await assert.rejects(bob.client.operate(operation), { status: 404 });
  const fetched = pilotPacket(await readDelivery(bob, scope.id));
  assert.equal(fetched.welcome, null);
  assert.equal(
    decryptDirectText({
      device: bob.device,
      delivery: decodePilotMessage(fetched),
      sender: alice.participant,
      recipient: bob.participant,
    }),
    conversationText,
  );
  assert.deepEqual(
    await bob.client.operate({
      operation: 'acknowledge',
      id: scope.id,
      directory: bob.directory,
      hash,
    }),
    { status: 'received' },
  );
  assert.deepEqual(await bob.client.operate(operation), {
    scope,
    archive: packet.archive,
  });
  return packet;
}

async function exerciseLinkedBinding(
  linked: AuthorizedActor,
  other: AuthorizedActor,
  store: PilotStore,
) {
  const authority = {
    session: linked.session,
    directory: linked.directory,
    sign: (statement: string) => sign(linked.identity.signing, statement),
  };
  const binding = await bindPilotDevice(authority, linked.device);
  const request = { operation: 'bind-device', binding };
  await assert.rejects(other.client.operate(request), { status: 403 });
  await assert.rejects(
    linked.client.operate({
      ...request,
      binding: {
        ...binding,
        body: { ...binding.body, keyPackage: encode(Uint8Array.of(1)) },
      },
    }),
    { status: 409, message: 'Invalid device signature.' },
  );
  await assert.rejects(
    linked.client.operate({
      ...request,
      binding: {
        ...binding,
        keyProof: encode(new Uint8Array(2420)),
      },
    }),
    { status: 403, message: 'Experimental device key proof rejected.' },
  );
  await assert.rejects(store.deviceKey(linked.session), { status: 403 });
  assert.deepEqual(await linked.client.operate(request), { status: 'bound' });
  assert.deepEqual(await linked.client.operate(request), { status: 'bound' });
  await verifyPilotDeviceBinding(
    binding,
    linked.event,
    runtime.verify_identity_signature,
  );
  const replacement = new runtime.DirectDevice(memberIdentity(linked.session));
  try {
    await assert.rejects(
      linked.client.operate({
        ...request,
        binding: await bindPilotDevice(authority, replacement),
      }),
      { status: 409 },
    );
  } finally {
    replacement.free();
  }
  assert.equal(await store.deviceKey(linked.session), binding.body.signingKey);
}

async function recoverConversationArchive(input: {
  origin: string;
  store: PilotStore;
  sender: Actor;
  packet: PilotPacket;
  accounts: {
    wallet: TestWallet;
    capsule: RecoveryCapsule;
    credential: Uint8Array<ArrayBuffer>;
  }[];
}): Promise<void> {
  const { origin, store, sender, packet, accounts } = input;
  const unrelated = await actor(origin, Wallet.createRandom());
  try {
    await assert.rejects(
      unrelated.client.operate({ operation: 'archive', id: packet.scope.id }),
      { status: 404 },
    );
  } finally {
    unrelated.device.free();
  }
  for (const { wallet, capsule, credential } of accounts) {
    const candidate = await actor(origin, wallet);
    try {
      await exerciseRecovery({
        store,
        candidate,
        alice: sender,
        packet,
        capsule,
        credential,
        expectedText: conversationText,
      });
    } finally {
      candidate.device.free();
    }
  }
}

type RecoverBoth = (
  input: Omit<Parameters<typeof recoverConversationArchive>[0], 'origin'>,
) => Promise<void>;

async function exercise(
  origin: string,
  store: LabRoster,
  recoverBoth: RecoverBoth,
): Promise<void> {
  const credential = crypto.getRandomValues(new Uint8Array(32));
  const otherCredential = crypto.getRandomValues(new Uint8Array(32));
  let sender: Actor | undefined;
  let recipient: Actor | undefined;
  try {
    const aliceWallet = Wallet.createRandom();
    const alice = await actor(origin, aliceWallet);
    sender = alice;
    const bobWallet = Wallet.createRandom();
    const bob = await actor(origin, bobWallet);
    recipient = bob;
    await assert.rejects(
      browserSession(origin).operate({ operation: 'start-recovery' }),
      { status: 401 },
    );
    const [senderSource, authorizedRecipient] = await Promise.all([
      authorizeDirectory(alice),
      authorizeDirectory(bob),
    ]);
    const senderCapsule = await provision(store, senderSource, otherCredential);
    const authorizedSender = await linkDirectory(origin, senderSource);
    alice.device.free();
    sender = authorizedSender;
    const capsule = await provision(store, bob, credential);
    await exerciseLinkedBinding(authorizedSender, authorizedRecipient, store);
    const publication = await exerciseDelivery({
      alice: authorizedSender,
      bob: authorizedRecipient,
      capsule,
    });
    await assert.rejects(
      alice.client.operate({
        operation: 'archive',
        id: publication.packet.scope.id,
      }),
      { status: 404 },
    );
    const conversation = await exerciseConversationArchive({
      alice: authorizedSender,
      bob: authorizedRecipient,
      owner: senderSource,
      senderCapsule,
      recipientCapsule: capsule,
    });
    await exerciseDirectoryChange({
      origin,
      wallet: bobWallet,
      alice: authorizedSender,
      bob: authorizedRecipient,
      publication,
    });
    await setBlocked(authorizedSender, authorizedRecipient, true);
    bob.device.free();
    recipient = undefined;
    const candidate = await actor(origin, bobWallet);
    try {
      await exerciseRecovery({
        store,
        candidate,
        alice: authorizedSender,
        packet: publication.packet,
        capsule,
        credential,
      });
    } finally {
      candidate.device.free();
    }
    await recoverBoth({
      store,
      sender: authorizedSender,
      packet: conversation,
      accounts: [
        {
          wallet: aliceWallet,
          capsule: senderCapsule,
          credential: otherCredential,
        },
        { wallet: bobWallet, capsule, credential },
      ],
    });
  } finally {
    credential.fill(0);
    otherCredential.fill(0);
    sender?.device.free();
    recipient?.device.free();
  }
}

async function withPilotHttp(
  {
    database,
    operate,
  }: {
    database: Database;
    operate: ReturnType<typeof createProtectedMessaging>;
  },
  run: (origin: string) => Promise<void>,
): Promise<void> {
  const server = createServer();
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const origin = `http://127.0.0.1:${address.port}`;
  const handler = createAccountHandler({
    service: new AccountService({
      store: database.authentication,
      origin,
      protectedAccounts: everyAccount,
    }),
    origin,
    devices: new DeviceService(database.devices, origin),
    contacts: new ContactService(database.contacts, database.devices),
    openMlsPilot: operate,
  });
  try {
    server.on('request', (request, response) => {
      void handler.handle(request, response).catch(() => response.destroy());
    });
    await run(origin);
  } finally {
    handler.close();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}

/** Created on first use: both accounts need their recovery code before that. */
function pairGroup(
  groups: Database['groups'],
  alice: AuthorizedActor,
  bob: AuthorizedActor,
): () => Promise<GroupEvent[]> {
  const create = async () => {
    const first = await groupFixtureEvent(alice);
    const { head } = await groups.commit(alice, { event: first });
    const added = await groupFixtureEvent(alice, {
      previous: head,
      event: first,
      target: bob.session.accountId,
      kind: 'add',
    });
    await groups.commit(alice, { event: added });
    return [first, added];
  };
  let created: Promise<GroupEvent[]> | undefined;
  return () => (created ??= create());
}

async function applicationBrowser(
  origin: string,
  pool: pg.Pool,
  uploads: AttachmentService,
  services: {
    database: Pick<
      Database,
      | 'groups'
      | 'groupMessages'
      | 'viewOnce'
      | 'daily'
      | 'backups'
      | 'publicProfiles'
      | 'socialCrypto'
      | 'socialDm'
      | 'socialHistory'
      | 'socialMedia'
    >;
    media: GroupMediaService;
    social: SocialDmService;
    status: StatusService;
  },
): Promise<void> {
  const { database, media, social, status } = services;
  const groups = database.groups;
  const wallet = Wallet.createRandom();
  const alice = await authorizeDirectory(await actor(origin, wallet));
  const bob = await authorizeDirectory(
    await actor(origin, Wallet.createRandom()),
  );
  const fresh = await actor(origin, wallet);
  try {
    await changeContact(bob, 'configure', { mode: 'wallet', inviteHash: null });
    await requestConsent(alice, bob);
    await acceptConsent(alice, bob);
    await database.daily.configure(bob, bob.session.profileRevision, {
      online: false,
      lastSeen: false,
      readReceipts: true,
    });
    await database.daily.subscribe(bob, {
      endpoint: `https://fcm.googleapis.com/fcm/send/synthetic-${crypto.randomUUID()}`,
      keys: { p256dh: 'A'.repeat(87), auth: 'A'.repeat(22) },
    });
    const groupEvents = pairGroup(groups, alice, bob);
    const respond = applicationBrowserActions({
      origin,
      alice,
      bob,
      fresh,
      uploads,
      groupEvents,
      groupDatabase: database,
      media,
      social,
      status,
      pool,
    });
    const server = createServer((request, response) => {
      void applicationBrowserRequest(request, response, respond).catch(
        (error: unknown) => {
          response
            .writeHead(
              error instanceof HttpFailure || error instanceof AccountError
                ? error.status
                : 500,
            )
            .end();
        },
      );
    });
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      assert.ok(address && typeof address === 'object');
      const result = await runOpenMlsChrome(
        `http://127.0.0.1:${address.port}/?conversation-client`,
      );
      assert.deepEqual(result, {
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
      });
      const { rows } = await pool.query<{ version: string | null }>(
        `SELECT copy->'manifest'->>'version' AS version
         FROM hash_talk.protected_deliveries
         WHERE (sender = $1 AND recipient = $2) OR (sender = $2 AND recipient = $1)
         ORDER BY sequence`,
        [alice.session.accountId, bob.session.accountId],
      );
      // The deleted reply and the cancelled attachment keep no manifest.
      assert.deepEqual(
        rows.flatMap(({ version }, index) => (version ? [] : [index])),
        [1, 10],
      );
      assert.equal(rows.length, 15);
      assert.equal(rows[0]?.version, '2');
      const collected = await pool.query<{ collected: boolean }>(
        `SELECT m.copy='{}'::jsonb AND m.charge=512 AND m.sender_charge=0 AND m.recipient_charge=0 AND NOT EXISTS(SELECT 1 FROM hash_talk.protected_grants g WHERE g.message_id=m.id) AS collected FROM hash_talk.protected_deliveries m WHERE m.sender=$1 AND m.recipient=$2 AND m.deletion->'payload' ? 'backup'`,
        [bob.session.accountId, alice.session.accountId],
      );
      assert.deepEqual(collected.rows, [{ collected: true }]);
      const directOnce = await pool.query<{ erased: boolean }>(
        "SELECT header IS NULL AND octet_length(ciphertext)=0 AND consumed_at IS NOT NULL AS erased FROM hash_talk.view_once_payloads WHERE scope='private' AND sender=ANY($1::uuid[])",
        [[alice.session.accountId, bob.session.accountId]],
      );
      assert.equal(directOnce.rows.length, 4);
      assert.ok(directOnce.rows.every(({ erased }) => erased));
      const handles = await pool.query<{ version: string; encrypted: boolean }>(
        `SELECT body->'protected'->'manifest'->>'version' AS version,body->>'version'='2' AS encrypted FROM hash_talk.social_messages ORDER BY sequence`,
      );
      assert.equal(handles.rows.length, 7);
      assert.equal(handles.rows[0]?.version, '2');
      assert.ok(handles.rows.every(({ encrypted }) => encrypted));
      const socialMedia = await pool.query<{ status: string }>(
        'SELECT status FROM hash_talk.social_media',
      );
      assert.ok(socialMedia.rows.length > 0);
      assert.ok(socialMedia.rows.every(({ status }) => status === 'accepted'));
      const personal = await pool.query<{ matches: boolean }>(
        'SELECT q.used_bytes=t.used_bytes AS matches FROM hash_talk.account_quota_usage q JOIN hash_talk.account_quota_totals t USING(account_id) WHERE q.account_id=ANY($1::uuid[])',
        [[alice.session.accountId, bob.session.accountId]],
      );
      assert.equal(personal.rows.length, 2);
      assert.ok(personal.rows.every(({ matches }) => matches));
      await verifyNativeGroupIndex(
        pool,
        database.groupMessages,
        bob,
        (await groupEvents()).at(-1)!,
      );
      await writeFile(
        new URL('application-browser-result.json', scratch),
        JSON.stringify(
          {
            sentAndReplied: true,
            preparedPackagePoolRefilledAfterDurableJoin: true,
            groupConversationAndRecoveredHistory: true,
            recoveredSentAndReceivedHistory: true,
            replyUsedAcceptedMlsOpening: true,
            retryDidNotDuplicate: true,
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
          },
          null,
          2,
        ) + '\n',
      );
      process.stdout.write(
        'Protected conversation client send, reply and recovery passed in Chrome.\n',
      );
      const origin = `http://127.0.0.1:${address.port}`;
      await mediaBrowser(origin);
      const groupState = await runOpenMlsChrome(`${origin}/?group-session`);
      assert.deepEqual(groupState, {
        chunkedCheckpoint: true,
        durableGroupStage: true,
        durableGroupMessage: true,
        synchronizedOfflineGroupJoin: true,
        synchronizedGroupEpoch: true,
        stageReplayRejected: true,
        clearedGroupCursorReset: true,
        automaticGroupAdmission: true,
        acceptedGroupStageRetry: true,
        automaticGroupRenewal: true,
        rejectedGroupStageDiscarded: true,
      });
      process.stdout.write(
        'Protected group stage and message checkpoints passed in Chrome.\n',
      );
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  } finally {
    await status.close();
    for (const { device } of [alice, bob, fresh]) device.free();
  }
}

async function verifyNativeGroupIndex(
  pool: pg.Pool,
  store: Database['groupMessages'],
  bob: AuthorizedActor,
  group: GroupEvent,
) {
  const scope = { groupId: group.groupId, head: await groupEventHash(group) };
  const authority = { session: bob.session, directory: bob.directory };
  const page = object(await store.page(authority, { ...scope, after: 0 }));
  const items = page['items'];
  assert.ok(Array.isArray(items));
  assert.equal(items.length, 9);
  const rows = items.map((raw) => {
    const item = object(raw);
    const packet = object(item['packet']);
    assert.equal(packet['version'], 2);
    assert.equal(packet['proofHash'], item['hash']);
    assert.ok(['text', 'attachment'].includes(String(packet['kind'])));
    return {
      id: uuid(item['id']),
      hash: fingerprint(item['hash']),
      sender: uuid(item['sender']),
    };
  });
  const once = await pool.query<{
    erased: boolean;
    bytes: number;
    grants: number;
  }>(
    `SELECT NOT EXISTS(SELECT 1 FROM hash_talk.group_view_once_deliveries d WHERE d.message_id=p.id AND d.key IS NOT NULL) AS erased, octet_length(p.ciphertext) AS bytes, jsonb_array_length(p.manifest->'recipients') AS grants FROM hash_talk.group_view_once_payloads p WHERE p.group_id=$1 AND p.attached`,
    [group.groupId],
  );
  assert.equal(once.rows.length, 3);
  assert.ok(
    once.rows.every(
      ({ erased, bytes, grants }) => erased && bytes === 0 && grants === 1,
    ),
  );
  const received = rows.filter(
    ({ sender }) => sender !== bob.session.accountId,
  );
  await store.received(authority, {
    ...scope,
    items: received.map(({ id, hash }) => ({ id, hash })),
  });
  const own = rows.find(({ sender }) => sender === bob.session.accountId);
  assert.ok(own);
  const {
    rows: [stored],
  } = await pool.query<{ proof: unknown }>(
    'SELECT proof FROM hash_talk.protected_group_history_copies WHERE id=$1 AND ready',
    [own.id],
  );
  assert.ok(stored);
  const deletion = {
    deviceId: bob.session.deviceId,
    directory: bob.directory,
    payload: {
      ...scope,
      id: own.id,
      hash: own.hash,
      revision: bob.event.revision,
    },
  };
  await store.updates.remove(
    authority,
    { ...scope, id: own.id, hash: own.hash },
    {
      ...deletion,
      signature: await sign(
        bob.identity.signing,
        messageBody(
          bob.session.accountId,
          bob.session.deviceId,
          'group-message-delete',
          deletion,
        ),
      ),
    },
  );
  const {
    rows: [deleted],
  } = await pool.query<{ proof: unknown; charge: number; parts: number }>(
    `SELECT proof,charge::integer,(SELECT count(*)::integer FROM hash_talk.protected_group_history_parts WHERE copy=$1) AS parts
     FROM hash_talk.protected_group_history_copies WHERE id=$1`,
    [own.id],
  );
  assert.deepEqual(deleted, { proof: null, charge: 512, parts: 0 });
  const request = groupStagePort(bob);
  assert.deepEqual(
    await request('group-pilot-archive-history-reserve', {
      ...scope,
      proof: stored.proof,
    }),
    { id: own.id, ready: true, parts: [] },
  );
  assert.deepEqual(
    await request('group-pilot-archive-history-confirm', {
      ...scope,
      id: own.id,
    }),
    { id: own.id, ready: true },
  );
  await assert.rejects(
    request('group-pilot-archive-history-manifest', { ...scope, id: own.id }),
    { status: 404 },
  );
}

async function mediaBrowser(origin: string): Promise<void> {
  const result = await runOpenMlsChrome(`${origin}/?media-attachment`);
  assert.deepEqual(result, {
    independentlyProtectedMediaDescriptor: true,
    maximumFileAndThumbnailSize: true,
    liveRecipientAndBothArchivesOpened: true,
    tamperedDescriptorAndWrongConversationRejected: true,
    tamperedUploadReferencesRejected: true,
    differingPublicAndPrivateReferencesRejected: true,
    tamperedFileRejected: true,
  });
  await writeFile(
    new URL('media-browser-result.json', scratch),
    `${JSON.stringify(result, null, 2)}\n`,
  );
  process.stdout.write(
    'Protected attachment and thumbnail opened through live MLS and both archives in Chrome.\n',
  );
}

function applicationBrowserActions({
  origin,
  alice,
  bob,
  fresh,
  uploads,
  groupEvents,
  groupDatabase,
  media,
  social,
  status,
  pool,
}: {
  origin: string;
  alice: AuthorizedActor;
  bob: AuthorizedActor;
  fresh: Actor;
  uploads: AttachmentService;
  groupEvents: () => Promise<GroupEvent[]>;
  groupDatabase: Pick<
    Database,
    | 'groups'
    | 'groupMessages'
    | 'viewOnce'
    | 'daily'
    | 'backups'
    | 'publicProfiles'
    | 'socialCrypto'
    | 'socialDm'
    | 'socialHistory'
  >;
  media: GroupMediaService;
  social: SocialDmService;
  status: StatusService;
  pool: pg.Pool;
}) {
  const actors = new Map<
    string,
    {
      session: AccountSession;
      client: Actor['client'];
      events: AuthorizedActor['event'][];
      identity?: AuthorizedActor['identity'];
    }
  >([
    ['alice', { ...alice, events: [alice.event] }],
    ['bob', { ...bob, events: [bob.event] }],
    ['fresh', { ...fresh, events: [alice.event] }],
  ]);
  const quotaProbe = protectedQuotaProbe(pool);
  return async (raw: unknown): Promise<unknown> => {
    const data = object(raw);
    const role = data['role'];
    assert.ok(typeof role === 'string');
    const subject = actors.get(role);
    assert.ok(subject);
    if (['group', 'group-api'].includes(String(data['action'])))
      return fixtureGroupAction(
        {
          database: groupDatabase,
          media,
          social,
          status,
          events: groupEvents,
          subject,
        },
        data,
      );
    switch (data['action']) {
      case 'authority':
        return {
          session: subject.session,
          directory: await eventHash(subject.events.at(-1)!),
          events: subject.events,
        };
      case 'operate':
        await quotaProbe(subject, data['input']);
        return subject.client.operate(data['input']);
      case 'block-attachment-recipient':
        assert.equal(role, 'bob');
        await setBlocked(bob, alice, true);
        return true;
      case 'upload':
        return fixtureAttachmentOperation(
          uploads,
          {
            session: subject.session,
            directory: await eventHash(subject.events.at(-1)!),
          },
          data['input'],
        );
      case 'sign':
        return fixtureBrowserSign(subject.identity, data['input']);
      case 'link': {
        assert.equal(role, 'alice');
        const linked = await linkDirectory(origin, alice);
        alice.event = linked.event;
        alice.directory = linked.directory;
        subject.events.push(linked.event);
        actors.get('fresh')!.events = [...subject.events];
        linked.device.free();
        actors.set('linked', { ...linked, events: [...subject.events] });
        return true;
      }
      case 'authorize': {
        assert.equal(role, 'fresh');
        assert.equal(subject.identity, undefined);
        const restored = await recoverBrowserDirectory(fresh, alice);
        subject.identity = restored.identity;
        subject.events.push(restored.event);
        return true;
      }
      default:
        throw new Error('Unknown synthetic browser fixture action.');
    }
  };
}

function fixtureBrowserSign(
  identity: AuthorizedActor['identity'] | undefined,
  statement: unknown,
) {
  assert.ok(
    identity && typeof statement === 'string' && statement.length <= 8192,
  );
  return sign(identity.signing, statement);
}

function protectedQuotaProbe(pool: pg.Pool) {
  let checked = false;
  return async (actor: Pick<Actor, 'client' | 'session'>, raw: unknown) => {
    if (checked || object(raw)['operation'] !== 'publish-protected') return;
    const account = actor.session.accountId;
    const {
      rows: [before],
    } = await pool.query<{ used_bytes: string }>(
      'SELECT used_bytes::text FROM hash_talk.account_quota_usage WHERE account_id=$1',
      [account],
    );
    assert.ok(before);
    await pool.query(
      'UPDATE hash_talk.account_quota_usage SET used_bytes=$2 WHERE account_id=$1',
      [account, vaultQuota],
    );
    try {
      await assert.rejects(actor.client.operate(raw), { status: 413 });
    } finally {
      await pool.query(
        'UPDATE hash_talk.account_quota_usage SET used_bytes=$2 WHERE account_id=$1',
        [account, before.used_bytes],
      );
    }
    checked = true;
  };
}

async function fixtureGroupAction(
  context: {
    database: Pick<
      Database,
      | 'groups'
      | 'groupMessages'
      | 'viewOnce'
      | 'daily'
      | 'backups'
      | 'publicProfiles'
      | 'socialCrypto'
      | 'socialDm'
      | 'socialHistory'
    >;
    media: GroupMediaService;
    social: SocialDmService;
    status: StatusService;
    events: () => Promise<GroupEvent[]>;
    subject: { session: AccountSession; events: AuthorizedActor['event'][] };
  },
  data: Record<string, unknown>,
) {
  const { database, media, social, status, events, subject } = context;
  if (data['action'] === 'group') return events();
  const directory = subject.events.at(-1);
  assert.ok(directory);
  const authority = {
    session: subject.session,
    directory: await eventHash(directory),
  };
  const request = object(data['input']);
  const operation = request['operation'];
  if (typeof operation === 'string' && operation.startsWith('handle-'))
    return fixtureHandleAction({ database, social, authority }, request);
  if (operation === 'personal-clean')
    return fixturePersonalClean(
      database.backups,
      authority,
      directory,
      request['payload'],
    );
  if (typeof operation === 'string' && operation.startsWith('status-'))
    return status.operate(authority, operation, object(request['payload']));
  if (typeof operation === 'string' && operation.startsWith('daily-'))
    return fixtureDirectDaily(
      database.daily,
      authority,
      operation,
      object(request['payload']),
    );
  return fixtureGroupApi(database, authority, request, media);
}

async function fixturePersonalClean(
  backups: Database['backups'],
  authority: { session: AccountSession; directory: string },
  directory: AuthorizedActor['event'],
  raw: unknown,
) {
  const proof = messageProof(raw);
  const signer = directory.devices.find(
    ({ id }) => id === authority.session.deviceId,
  );
  assert.ok(
    signer &&
      proof.deviceId === signer.id &&
      proof.directory === authority.directory,
  );
  await verify(
    signer.signing,
    proof.signature,
    messageBody(
      authority.session.accountId,
      signer.id,
      'personal-clean',
      proof,
    ),
  );
  return backups.clean(authority, proof);
}

function fixtureHandleAction(
  context: {
    database: Pick<
      Database,
      'socialDm' | 'socialCrypto' | 'publicProfiles' | 'socialHistory'
    >;
    social: SocialDmService;
    authority: { session: AccountSession; directory: string };
  },
  request: Record<string, unknown>,
) {
  const { database, social, authority } = context;
  const operation = request['operation'];
  if (
    typeof operation === 'string' &&
    operation.startsWith('handle-attachment-')
  )
    return social.operate(
      authority,
      operation.replace('handle-', 'dm-'),
      object(request['payload']),
    );
  if (operation === 'handle-open')
    return database.socialDm.open(
      authority,
      uuid(object(request['payload'])['peer']),
    );
  if (operation === 'handle-personal-snapshot')
    return database.socialHistory.snapshot(authority);
  if (operation === 'handle-personal-page') {
    const data = object(request['payload']);
    return database.socialHistory.page(authority, {
      snapshot: data['snapshot'] as NonNullable<
        Awaited<ReturnType<Database['socialHistory']['snapshot']>>
      >,
      after: integer(data['after'], Number.MAX_SAFE_INTEGER),
    });
  }
  if (operation === 'handle-profile')
    return database.publicProfiles.create(
      authority,
      String(object(request['payload'])['handle']),
    );
  if (operation === 'handle-directory')
    return database.socialCrypto.directory(authority, {
      peer: null,
      after: Number(object(request['payload'])['after']),
    });
  if (operation === 'handle-register')
    return database.socialCrypto.register(
      authority,
      object(request['payload'])['event'],
    );
  throw new Error('Unknown synthetic handle operation.');
}

function fixtureGroupApi(
  database: Pick<
    Database,
    'groups' | 'groupMessages' | 'viewOnce' | 'daily' | 'backups'
  >,
  authority: { session: AccountSession; directory: string },
  input: unknown,
  media: GroupMediaService,
) {
  const request = object(input);
  const payload = object(request['payload']);
  const operation = request['operation'];
  if (
    typeof operation === 'string' &&
    operation.startsWith('group-attachment-')
  )
    return media.operate(authority, operation, payload);
  if (typeof operation === 'string' && operation.startsWith('view-once-')) {
    const installed = operation === 'view-once-open-installed';
    return database.viewOnce.operate(
      authority,
      installed ? 'view-once-open' : operation,
      payload,
      installed,
    );
  }
  const scope = {
    groupId: uuid(payload['groupId']),
    head: fingerprint(payload['head']),
  };
  switch (request['operation']) {
    case 'group-directory': {
      const accounts = payload['accounts'];
      assert.ok(Array.isArray(accounts));
      return database.groups.directory(authority, {
        ...scope,
        accounts: accounts.map((raw) => {
          const entry = object(raw);
          return {
            accountId: uuid(entry['accountId']),
            after: integer(entry['after'], 128),
          };
        }),
      });
    }
    case 'group-message-page':
      return database.groupMessages.page(authority, {
        ...scope,
        after: integer(payload['after'], Number.MAX_SAFE_INTEGER),
      });
    case 'group-message-accepted':
      return database.groupMessages.acceptedPacket(authority, {
        ...scope,
        id: uuid(payload['id']),
        hash: fingerprint(payload['hash']),
      });
    default:
      throw new Error('Unknown synthetic group API operation.');
  }
}

function fixtureDirectDaily(
  daily: Database['daily'],
  authority: { session: AccountSession; directory: string },
  operation: string,
  payload: Record<string, unknown>,
) {
  switch (operation) {
    case 'daily-state':
      return daily.state(authority, uuid(payload['peer']));
    case 'daily-read': {
      const ids = payload['ids'];
      assert.ok(Array.isArray(ids));
      return daily
        .read(authority, uuid(payload['peer']), ids.map(uuid))
        .then(() => true);
    }
    case 'daily-receipts': {
      const ids = payload['ids'];
      assert.ok(Array.isArray(ids));
      return daily.receipts(authority, ids.map(uuid));
    }
    case 'daily-dismiss-notifications':
      return daily
        .dismissNotifications(authority, uuid(payload['peer']))
        .then(() => true);
    case 'daily-private-candidates':
      return daily.privateCandidates(authority);
    default:
      throw new Error('Unexpected direct daily fixture action.');
  }
}

function fixtureAttachmentOperation(
  uploads: AttachmentService,
  authority: Pick<AuthorizedActor, 'session' | 'directory'>,
  raw: unknown,
) {
  const input = object(raw);
  const operation = input['operation'];
  assert.ok(
    typeof operation === 'string' &&
      [
        'attachment-reserve',
        'attachment-part',
        'attachment-finish',
        'attachment-cancel',
      ].includes(operation),
  );
  return uploads.operate(authority, operation, object(input['payload']));
}

async function recoverBrowserDirectory(
  candidate: Actor,
  owner: AuthorizedActor,
) {
  const identity = await createIdentity(
    candidate.session.deviceId,
    'Synthetic recovered browser',
  );
  const event = await prepareEvent({
    accountId: candidate.session.accountId,
    previous: owner.event,
    kind: 'recover',
    signer: 'recovery',
    signing: owner.recovery.signing,
    root: owner.recovery.root,
    identities: [identity.public],
    ring: freshKeyring(candidate.session.accountId, owner.ring),
    profile: null,
  });
  await candidate.client.post('/api/account/devices/commit', {
    event,
    profile: null,
  });
  return { identity, event };
}

async function applicationBrowserRequest(
  request: IncomingMessage,
  response: ServerResponse,
  respond: ReturnType<typeof applicationBrowserActions>,
): Promise<void> {
  const route = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
  if (request.method === 'POST' && route === '/fixture') {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > pilotLargeBodyLimit + 65536)
        throw new Error('Synthetic request is too large.');
      chunks.push(chunk);
    }
    const answer = await respond(
      JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown,
    );
    response
      .writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify(answer));
    return;
  }
  const asset = route === '/' ? 'index.html' : route.slice(1);
  if (
    request.method !== 'GET' ||
    !/^(?:index\.html|probe\.js|attachment-worker\.js|matrix-crypto-18\.9\.0\.wasm|openmls-pilot(?:\.js|_bg\.wasm))$/u.test(
      asset,
    )
  ) {
    response.writeHead(404).end();
    return;
  }
  const types: Record<string, string> = {
    html: 'text/html',
    js: 'text/javascript',
    wasm: 'application/wasm',
  };
  response.writeHead(200, { 'content-type': types[asset.split('.').at(-1)!]! });
  response.end(await readFile(new URL(`assets/${asset}`, scratch)));
}

function archiveBinding(user: AuthorizedActor, seed: Uint8Array<ArrayBuffer>) {
  return bindPilotArchive({
    runtime,
    device: user.device,
    seed,
    authority: {
      session: user.session,
      directory: user.directory,
      sign: (statement) => sign(user.identity.signing, statement),
    },
  });
}

async function bindArchiveUser(
  user: AuthorizedActor,
  seed: Uint8Array<ArrayBuffer>,
) {
  const access = await archiveBinding(user, seed);
  assert.deepEqual(
    await user.client.operate({ operation: 'bind-archive', access }),
    { status: 'bound' },
  );
  return access;
}

const protectedText =
  'Synthetic message for authorized devices without an MLS key package.';

interface ProtectedPair {
  alice: AuthorizedActor;
  bob: AuthorizedActor;
  archiveKeys: { sender: string; recipient: string };
}

async function prepareProtectedSend(
  input: ProtectedPair,
  followUp?: { text: string; session: LiveConversationSession },
  media?: { id: string; content: AttachmentContent },
) {
  const { alice, bob, archiveKeys } = input;
  const material = object(
    await alice.client.operate({
      operation: 'archive-material',
      peer: bob.session.accountId,
      directory: alice.directory,
    }),
  );
  return prepareProtectedText({
    runtime,
    sender: alice.device,
    senderDevice: alice.session.deviceId,
    id: media?.id ?? crypto.randomUUID(),
    ...(media
      ? { attachment: media.content }
      : { text: followUp?.text ?? protectedText }),
    ...(followUp
      ? { session: followUp.session }
      : { packages: material['packages'] }),
    participants: {
      sender: {
        directory: alice.event,
        accesses: material['sender'],
        archiveKey: base64(archiveKeys.sender, 2048),
      },
      recipient: {
        directory: bob.event,
        accesses: material['recipient'],
        archiveKey: base64(archiveKeys.recipient, 2048),
      },
    },
  });
}

function protectedRequest(user: AuthorizedActor, id: string) {
  return { operation: 'protected-delivery', directory: user.directory, id };
}

async function openProtectedCopy(input: {
  user: AuthorizedActor;
  seed: Uint8Array<ArrayBuffer>;
  publication: ProtectedPublication;
  sender: AuthorizedActor;
  text?: string;
}) {
  const { user, seed, publication, sender, text = protectedText } = input;
  const scope = publication.manifest.scope;
  const delivery = protectedDelivery(
    await user.client.operate(protectedRequest(user, scope.id)),
  );
  const attempt = {
    runtime,
    device: user.session,
    seed,
    scope,
    senderKey: sender.participant.signingKey,
  };
  const opened = await readProtectedDelivery({ ...attempt, delivery });
  assert.equal(opened.text, text);
  await assert.rejects(
    readProtectedDelivery({
      ...attempt,
      delivery: { ...delivery, envelope: encode(Uint8Array.of(1)) },
    }),
    /protected delivery rejected/u,
  );
  await assert.rejects(
    readProtectedDelivery({
      ...attempt,
      seed: new Uint8Array(48),
      delivery,
    }),
    /protected delivery rejected/u,
  );
  const receipt = {
    operation: 'acknowledge-protected',
    id: scope.id,
    directory: user.directory,
  };
  await assert.rejects(
    user.client.operate({ ...receipt, hash: await digest('mismatched copy') }),
    { status: 409 },
  );
  assert.deepEqual(
    await user.client.operate({ ...receipt, hash: opened.hash }),
    { status: 'received' },
  );
}

async function bindReadyDevice(user: AuthorizedActor): Promise<void> {
  const binding = await bindPilotDevice(
    {
      session: user.session,
      directory: user.directory,
      sign: (statement) => sign(user.identity.signing, statement),
    },
    user.device,
  );
  assert.deepEqual(
    await user.client.operate({ operation: 'bind-device', binding }),
    { status: 'bound' },
  );
}

async function groupFixtureEvent(
  owner: AuthorizedActor,
  change?: {
    previous: string;
    event: GroupEvent;
    target: string;
    kind: 'add' | 'remove';
  },
): Promise<GroupEvent> {
  const accountId = owner.session.accountId;
  const transition = change
    ? {
        groupId: change.event.groupId,
        previous: change.previous,
        revision: change.event.revision + 1,
        kind: change.kind,
        target: change.target,
      }
    : {
        groupId: crypto.randomUUID(),
        previous: null,
        revision: 1,
        kind: 'create' as const,
        target: null,
      };
  const members: GroupEvent['members'] = [
    { accountId, role: 'owner', joined: 1 },
  ];
  if (change?.kind === 'add')
    members.push({
      accountId: change.target,
      role: 'member',
      joined: transition.revision,
    });
  members.sort((left, right) => left.accountId.localeCompare(right.accountId));
  const event: GroupEvent = {
    version: 1,
    ...transition,
    epoch: transition.revision,
    actor: accountId,
    deviceId: owner.session.deviceId,
    directory: owner.directory,
    authorityRevision: owner.event.revision,
    owner: accountId,
    members,
    consent: null,
    signature: '',
  };
  event.signature = await sign(owner.identity.signing, groupEventProof(event));
  return event;
}

function groupStagePort(user: AuthorizedActor): GroupStagePort {
  return (operation, payload) =>
    user.client.operate({ operation, directory: user.directory, ...payload });
}

function verifyFixturePublisher(owner: AuthorizedActor, access: unknown) {
  return verifyGroupPublisher({
    runtime,
    device: owner.session,
    access,
    history: [owner.event],
  });
}

async function transferInterruptedStage(
  pair: { owner: AuthorizedActor; member: AuthorizedActor },
  prepared: PreparedGroupStage,
  objects: GroupStageObjects,
) {
  const owner = groupStagePort(pair.owner);
  const member = groupStagePort(pair.member);
  const { groupId, head } = prepared.proof.manifest;
  const scope = { groupId, head, id: prepared.id };
  const interrupted = new Error(
    'Simulated lost response after persisting a group part.',
  );
  const loseReply: GroupStagePort = async (operation, payload) => {
    const result = await owner(operation, payload);
    if (operation === 'group-pilot-stage-put') throw interrupted;
    return result;
  };
  await assert.rejects(
    uploadGroupStage(loseReply, prepared, objects),
    interrupted,
  );
  await assert.rejects(owner('group-pilot-stage-confirm', scope), {
    status: 409,
  });
  await assert.rejects(member('group-pilot-stage-manifest', scope), {
    status: 404,
  });
  await assert.rejects(member('group-pilot-stage-authority', scope), {
    status: 404,
  });
  if (objects.tree) await assertIncompleteTree(owner, prepared, objects);
  await uploadGroupStage(owner, prepared, objects);
  await uploadGroupStage(owner, prepared, objects);
  await assert.rejects(owner('group-pilot-stage-cancel', scope), {
    status: 409,
  });
  assert.deepEqual(
    await member('group-pilot-stage-list', { groupId, head, after: 0 }),
    {
      items: [{ id: prepared.id, sequence: 1 }],
      next: null,
    },
  );
  const received = await readGroupStage({
    request: member,
    scope,
    publisher: async (manifest) => {
      assert.equal(manifest.publisher, pair.owner.session.accountId);
      assert.equal(manifest.device, pair.owner.session.deviceId);
      return verifyFixturePublisher(
        pair.owner,
        await member('group-pilot-stage-authority', scope),
      );
    },
    verify: runtime.verify_identity_signature,
  });
  assert.deepEqual(received.objects, {
    commit: objects.commit,
    welcome: objects.welcome,
  });
  return received;
}

async function groupLedger(pool: pg.Pool, groupId: string) {
  const {
    rows: [row],
  } = await pool.query<{
    text: string;
    total: string;
    global: string;
    stored: string;
  }>(
    `SELECT q.text_bytes::text AS text,t.text_bytes::text AS total,
       (SELECT used_bytes::text FROM hash_talk.content_usage WHERE singleton) AS global,
       ((SELECT coalesce(sum(charge),0) FROM hash_talk.protected_group_stages WHERE group_id=$1)
         +(SELECT coalesce(sum(charge),0) FROM hash_talk.protected_group_tree_blocks WHERE group_id=$1)
         +(SELECT coalesce(sum(charge),0) FROM hash_talk.protected_group_archive_epochs WHERE group_id=$1)
         +(SELECT coalesce(sum(charge),0) FROM hash_talk.protected_group_history_copies WHERE group_id=$1)
         +(SELECT coalesce(sum(charge),0) FROM hash_talk.protected_group_mls_members WHERE group_id=$1))::text AS stored
     FROM hash_talk.group_quota_usage q JOIN hash_talk.group_quota_totals t USING(group_id)
     WHERE q.group_id=$1`,
    [groupId],
  );
  assert.ok(row);
  return row;
}

async function checkGroupQuota(
  pool: pg.Pool,
  owner: AuthorizedActor,
  stage: PreparedGroupStage,
) {
  const { groupId } = stage.proof.manifest;
  const before = await groupLedger(pool, groupId);
  assert.equal(before.text, before.total);
  await pool.query('UPDATE hash_talk.groups SET clearing=true WHERE id=$1', [
    groupId,
  ]);
  try {
    await assert.rejects(
      groupStagePort(owner)('group-pilot-stage-reserve', {
        proof: stage.proof,
      }),
      {
        status: 409,
      },
    );
    assert.deepEqual(await groupLedger(pool, groupId), before);
  } finally {
    await pool.query('UPDATE hash_talk.groups SET clearing=false WHERE id=$1', [
      groupId,
    ]);
  }
  await pool.query(
    'UPDATE hash_talk.group_quota_usage SET text_bytes=$2 WHERE group_id=$1',
    [groupId, groupContentQuota],
  );
  try {
    await assert.rejects(
      groupStagePort(owner)('group-pilot-stage-reserve', {
        proof: stage.proof,
      }),
      {
        status: 413,
      },
    );
    const after = await groupLedger(pool, groupId);
    assert.equal(after.stored, before.stored);
    assert.equal(after.global, before.global);
  } finally {
    await pool.query(
      'UPDATE hash_talk.group_quota_usage SET text_bytes=$2 WHERE group_id=$1',
      [groupId, before.text],
    );
  }
  return before;
}

async function checkReusableTreeReservation(input: {
  pool: pg.Pool;
  owner: AuthorizedActor;
  stage: PreparedGroupStage;
  objects: GroupStageObjects;
}) {
  const { pool, owner, stage, objects } = input;
  const manifest = stage.proof.manifest;
  assert.ok(objects.tree && manifest.version === 2);
  const before = await groupLedger(pool, manifest.groupId);
  const { groupId, head, cut, mlsId, publisher, device } = manifest;
  const scope = {
    groupId,
    head,
    cut,
    mlsId,
    publisher,
    device,
    sequence: manifest.sequence + 1,
    previous: stage.id,
  };
  const reserved = await prepareGroupStage({
    scope,
    objects,
    device: owner.device,
  });
  const port = groupStagePort(owner);
  const progress = object(
    await port('group-pilot-stage-reserve', { proof: reserved.proof }),
  );
  assert.deepEqual(progress['missingBlocks'], []);
  const after = await groupLedger(pool, manifest.groupId);
  const {
    rows: [row],
  } = await pool.query<{ charge: string }>(
    'SELECT charge::text FROM hash_talk.protected_group_stages WHERE id=$1',
    [reserved.id],
  );
  assert.ok(row);
  assert.equal(Number(after.text) - Number(before.text), Number(row.charge));
  assert.deepEqual(
    await port('group-pilot-stage-reserve', { proof: reserved.proof }),
    progress,
  );
  assert.deepEqual(await groupLedger(pool, manifest.groupId), after);
  await port('group-pilot-stage-cancel', {
    groupId: manifest.groupId,
    head: manifest.head,
    id: reserved.id,
  });
  assert.deepEqual(await groupLedger(pool, manifest.groupId), before);
  await checkAbandonedTreeReservation({ pool, owner, scope, objects });
}

async function checkAbandonedTreeReservation(input: {
  pool: pg.Pool;
  owner: AuthorizedActor;
  scope: GroupTreeScope;
  objects: GroupStageObjects;
}) {
  const { pool, owner, scope, objects } = input;
  assert.ok(objects.tree);
  const before = await groupLedger(pool, scope.groupId);
  const payload = crypto.getRandomValues(new Uint8Array(64));
  const hash = await bytesHash(payload);
  const blocks = [
    ...objects.tree.references,
    { hash, bytes: payload.length },
  ].sort((first, second) => (first.hash < second.hash ? -1 : 1));
  const abandoned = await prepareGroupStage({
    scope,
    device: owner.device,
    objects: { ...objects, tree: { ...objects.tree, references: blocks } },
  });
  const port = groupStagePort(owner);
  const reservation = object(
    await port('group-pilot-stage-reserve', { proof: abandoned.proof }),
  );
  assert.deepEqual(reservation['missingBlocks'], [hash]);
  await port('group-pilot-stage-tree-put', {
    groupId: scope.groupId,
    head: scope.head,
    id: abandoned.id,
    hash,
    payload: encode(payload),
  });
  await pool.query(
    "UPDATE hash_talk.protected_group_stages SET expires_at=now()-interval '1 second' WHERE id=$1",
    [abandoned.id],
  );
  const replacement = await prepareGroupStage({
    scope,
    objects,
    device: owner.device,
  });
  const resumed = object(
    await port('group-pilot-stage-reserve', { proof: replacement.proof }),
  );
  assert.deepEqual(resumed['missingBlocks'], []);
  await port('group-pilot-stage-cancel', {
    groupId: scope.groupId,
    head: scope.head,
    id: replacement.id,
  });
  assert.deepEqual(await groupLedger(pool, scope.groupId), before);
}

async function assertIncompleteTree(
  owner: GroupStagePort,
  prepared: PreparedGroupStage,
  objects: GroupStageObjects,
) {
  const { id, proof } = prepared;
  const { groupId, head } = proof.manifest;
  assert.ok(objects.tree);
  const [ref] = objects.tree.references;
  assert.ok(ref);
  const scope = { groupId, head, id };
  const lost = new Error(
    'Simulated interruption before the shared tree is complete.',
  );
  const stopTree: GroupStagePort = (operation, payload) => {
    if (operation === 'group-pilot-stage-tree-put') return Promise.reject(lost);
    return owner(operation, payload);
  };
  await assert.rejects(uploadGroupStage(stopTree, prepared, objects), lost);
  await assert.rejects(owner('group-pilot-stage-confirm', scope), {
    status: 409,
  });
  const bytes = new Uint8Array(ref.bytes);
  await assert.rejects(
    owner('group-pilot-stage-tree-put', {
      ...scope,
      hash: ref.hash,
      payload: encode(bytes),
    }),
    { status: 400 },
  );
}

function groupMaterialRequest(
  user: AuthorizedActor,
  scope: { groupId: string; head: string },
  cut: unknown = null,
) {
  return user.client.operate({
    operation: 'group-pilot-material',
    directory: user.directory,
    ...scope,
    cut,
    after: null,
  });
}

/** The account's first code, saved the way account setup does. */
async function saveFirstCode(
  owner: AuthorizedActor,
  credential: Uint8Array<ArrayBuffer>,
): Promise<RecoveryCapsule> {
  const material = createRecoveryMaterial(runtime);
  try {
    const { capsule, request } = await preparedRecoveryCode({
      owner,
      material,
      credential,
      previous: null,
    });
    await owner.client.operate(request);
    return capsule;
  } finally {
    eraseRecoveryMaterial(material);
  }
}

async function readyGroupFixtureDevice(user: AuthorizedActor) {
  const credential = crypto.getRandomValues(new Uint8Array(32));
  const seed = crypto.getRandomValues(new Uint8Array(48));
  try {
    const capsule = await saveFirstCode(user, credential);
    const access = await bindArchiveUser(user, seed);
    return {
      credential,
      seed,
      capsule,
      participant: {
        directory: user.event,
        accesses: [access],
        archiveKey: base64(capsule.reference.archiveKey, 2048),
      },
    };
  } catch (error) {
    credential.fill(0);
    seed.fill(0);
    throw error;
  }
}

type GroupFixtureArchive = Awaited<
  ReturnType<typeof readyGroupFixtureDevice>
> & { earlier?: DirectoryEvent[] };

async function fixtureGroupEpoch(
  group: GroupEvent,
  owner: AuthorizedActor,
  members: GroupFixtureArchive[],
) {
  const head = await groupEventHash(group);
  const authority = await readGroupArchiveParticipants({
    runtime,
    group,
    request: groupStagePort(owner),
    history: (accountId) => {
      const member = members.find(
        ({ participant }) => participant.directory.accountId === accountId,
      );
      assert.ok(member);
      return Promise.resolve([
        ...(member.earlier ?? []),
        member.participant.directory,
      ]);
    },
  });
  const prepared = await prepareGroupArchiveEpoch({
    runtime,
    group,
    participants: authority.participants,
    publisher: owner.device,
    scope: {
      groupId: group.groupId,
      head,
      cut: authority.cut,
      epoch: group.epoch,
      id: crypto.randomUUID(),
      publisher: owner.session.accountId,
      device: owner.session.deviceId,
    },
  });
  const port = groupStagePort(owner);
  const archive = prepared.proof.manifest.scope;
  const scope = {
    groupId: archive.groupId,
    head: archive.head,
    cut: archive.cut,
  };
  const interrupted = new Error('Synthetic archive grant reply lost.');
  await assert.rejects(
    uploadGroupArchive(async (operation, payload) => {
      const response = await port(operation, payload);
      if (operation === 'group-pilot-archive-page') throw interrupted;
      return response;
    }, prepared),
    interrupted,
  );
  assert.equal(await port('group-pilot-archive-current', scope), null);
  await uploadGroupArchive(port, prepared);
  await uploadGroupArchive(port, prepared);
  assert.deepEqual(
    await port('group-pilot-archive-current', scope),
    prepared.proof,
  );
  return prepared;
}

async function checkGroupHistoryRecovery(input: {
  group: GroupEvent;
  owner: AuthorizedActor;
  member: AuthorizedActor;
  ownerArchive: GroupFixtureArchive;
  memberArchive: GroupFixtureArchive;
  pool: pg.Pool;
}) {
  const { group, owner, member, ownerArchive, memberArchive, pool } = input;
  const prepared = await fixtureGroupEpoch(group, owner, [
    ownerArchive,
    memberArchive,
  ]);
  const { epoch } = prepared;
  const content = 'x'.repeat(groupTextBytes);
  const copy = await prepareGroupHistoryCopy({
    epoch,
    sender: owner.device,
    text: content,
    scope: {
      groupId: group.groupId,
      archiveId: epoch.scope.id,
      id: crypto.randomUUID(),
      sender: owner.session.accountId,
      device: owner.session.deviceId,
    },
  });
  assert.ok(copy.proof.manifest.ciphertext.parts.length > 1);
  await assert.rejects(
    prepareGroupHistoryCopy({
      epoch,
      sender: owner.device,
      text: content + 'x',
      scope: copy.proof.manifest.scope,
    }),
  );
  const delivered = await transferGroupHistory({
    owner,
    member,
    head: epoch.scope.head,
    copy,
    pool,
  });
  async function unlock(
    recipient: GroupArchiveRecipient,
    seed: Uint8Array<ArrayBuffer>,
  ) {
    const response = object(
      await groupStagePort(member)('group-pilot-archive-read', {
        groupId: group.groupId,
        head: epoch.scope.head,
        id: epoch.scope.id,
        deviceId: recipient.deviceId,
      }),
    );
    return openGroupArchiveEpoch({
      runtime,
      scope: epoch.scope,
      proof: response['proof'],
      recipient,
      seed,
      page: response['page'],
      publisherKey: owner.device.signing_key(),
    });
  }
  const device = await unlock(member.session, memberArchive.seed);
  const read = (archive: typeof epoch) =>
    openGroupHistoryCopy({
      runtime,
      epoch: archive,
      proof: delivered.proof,
      bytes: delivered.bytes,
      senderKey: owner.device.signing_key(),
    });
  assert.equal(await read(device), content);
  const account = { accountId: member.session.accountId, deviceId: null };
  await withOpenedRecovery(
    {
      runtime,
      capsule: memberArchive.capsule,
      credential: memberArchive.credential,
    },
    async (material) =>
      assert.equal(await read(await unlock(account, material.seed)), content),
  );
  await assert.rejects(
    withOpenedRecovery(
      {
        runtime,
        capsule: memberArchive.capsule,
        credential: ownerArchive.credential,
      },
      () => Promise.resolve('unexpected recovery'),
    ),
  );
  await assert.rejects(unlock(member.session, ownerArchive.seed));
  const tampered = copy.bytes.slice();
  tampered[0]! ^= 1;
  await assert.rejects(
    openGroupHistoryCopy({
      runtime,
      epoch: device,
      proof: copy.proof,
      bytes: tampered,
      senderKey: owner.device.signing_key(),
    }),
  );
  return { old: device, copy };
}

async function transferGroupHistory(input: {
  owner: AuthorizedActor;
  member: AuthorizedActor;
  head: string;
  copy: Awaited<ReturnType<typeof prepareGroupHistoryCopy>>;
  pool: pg.Pool;
}) {
  const { owner, member, head, copy, pool } = input;
  const { groupId, id } = copy.proof.manifest.scope;
  const scope = { groupId, head, id };
  const send = groupStagePort(owner);
  const receive = groupStagePort(member);
  const before = await groupLedger(pool, groupId);
  const interrupted = new Error('Synthetic group history part reply lost.');
  await assert.rejects(
    uploadGroupHistoryCopy({
      head,
      ...copy,
      request: async (operation, payload) => {
        const response = await send(operation, payload);
        if (operation === 'group-pilot-archive-history-put') throw interrupted;
        return response;
      },
    }),
    interrupted,
  );
  await assert.rejects(send('group-pilot-archive-history-confirm', scope), {
    status: 409,
  });
  await assert.rejects(receive('group-pilot-archive-history-manifest', scope), {
    status: 404,
  });
  await assert.rejects(
    receive('group-pilot-archive-history-authority', scope),
    { status: 404 },
  );
  await uploadGroupHistoryCopy({ request: send, head, ...copy });
  await uploadGroupHistoryCopy({ request: send, head, ...copy });
  const after = await groupLedger(pool, groupId);
  assert.equal(after.text, after.total);
  assert.equal(
    Number(after.text) - Number(before.text),
    Number(after.stored) - Number(before.stored),
  );
  assert.equal(
    Number(after.global) - Number(before.global),
    Number(after.stored) - Number(before.stored),
  );
  const listed = object(
    await receive('group-pilot-archive-history-list', {
      groupId,
      head,
      before: null,
    }),
  );
  assert.ok(Array.isArray(listed['items']));
  assert.equal(object(listed['items'][0])['id'], id);
  const delivered = await readGroupHistoryCopy({
    request: receive,
    scope,
    runtime,
    sender: async (manifest) => {
      assert.equal(manifest.scope.sender, owner.session.accountId);
      return verifyFixturePublisher(
        owner,
        await receive('group-pilot-archive-history-authority', scope),
      );
    },
  });
  assert.deepEqual(delivered, copy);
  return delivered;
}

async function recoverGroupHistoryOnLinkedDevice(input: {
  linked: AuthorizedActor;
  owner: AuthorizedActor;
  memberArchive: GroupFixtureArchive;
  head: string;
  previous: Awaited<ReturnType<typeof checkGroupHistoryRecovery>>;
}) {
  const { linked, owner, memberArchive, head, previous } = input;
  const scope = previous.old.scope;
  const recipient = { accountId: linked.session.accountId, deviceId: null };
  const request = groupStagePort(linked);
  const response = object(
    await request('group-pilot-archive-read', {
      groupId: scope.groupId,
      head,
      id: scope.id,
      deviceId: null,
    }),
  );
  const delivered = await readGroupHistoryCopy({
    request,
    scope: {
      groupId: scope.groupId,
      head,
      id: previous.copy.proof.manifest.scope.id,
    },
    runtime,
    sender: () => Promise.resolve(owner.device.signing_key()),
  });
  await withOpenedRecovery(
    {
      runtime,
      capsule: memberArchive.capsule,
      credential: memberArchive.credential,
    },
    async ({ seed }) => {
      const epoch = await openGroupArchiveEpoch({
        runtime,
        scope,
        proof: response['proof'],
        page: response['page'],
        recipient,
        publisherKey: owner.device.signing_key(),
        seed,
      });
      assert.equal(
        await openGroupHistoryCopy({
          runtime,
          epoch,
          ...delivered,
          senderKey: owner.device.signing_key(),
        }),
        'x'.repeat(groupTextBytes),
      );
    },
  );
}

async function clearProtectedGroupFixture(input: {
  owner: AuthorizedActor;
  scope: { groupId: string; head: string };
  retention: Database['groupRetention'];
  pool: pg.Pool;
  anchor: string;
}) {
  const { owner, scope, retention, pool } = input;
  const before = await groupLedger(pool, scope.groupId);
  await retention.clear(owner, scope);
  for (let attempt = 0; attempt < 12; attempt++) {
    await retention.tick();
    const {
      rows: [row],
    } = await pool.query<{ clearing: boolean }>(
      'SELECT clearing FROM hash_talk.groups WHERE id=$1',
      [scope.groupId],
    );
    if (!row?.clearing) break;
  }
  const after = await groupLedger(pool, scope.groupId);
  assert.equal(after.text, after.total);
  assert.equal(
    Number(after.stored),
    1024,
    'Only two accepted history markers remain charged.',
  );
  assert.equal(
    Number(before.stored) - Number(after.stored),
    Number(before.global) - Number(after.global),
  );
  const port = groupStagePort(owner);
  const page = object(
    await port('group-pilot-archive-history-list', { ...scope, before: null }),
  );
  assert.ok(Array.isArray(page['items']));
  assert.equal(page['items'].length, 2);
  assert.ok(page['items'].every((entry) => object(entry)['removed'] === true));
  for (const entry of page['items'])
    await assert.rejects(
      port('group-pilot-archive-history-manifest', {
        ...scope,
        id: object(entry)['id'],
      }),
      { status: 404 },
    );
  assert.deepEqual(
    await port('group-pilot-stage-list', { ...scope, after: 0 }),
    { items: [], next: null },
  );
  assert.deepEqual(
    await port('group-pilot-stage-list', {
      ...scope,
      after: 1,
      anchor: input.anchor,
    }),
    { items: [], next: null, reset: true },
  );
}

async function checkRemovedGroupHistory(input: {
  group: GroupEvent;
  owner: AuthorizedActor;
  member: AuthorizedActor;
  ownerArchive: GroupFixtureArchive;
  memberArchive: GroupFixtureArchive;
  previous: Awaited<ReturnType<typeof checkGroupHistoryRecovery>>;
}) {
  const { group, owner, member, ownerArchive, memberArchive, previous } = input;
  const next = await fixtureGroupEpoch(group, owner, [ownerArchive]);
  await assert.rejects(
    groupStagePort(member)('group-pilot-archive-history-manifest', {
      groupId: group.groupId,
      head: next.epoch.scope.head,
      id: previous.copy.proof.manifest.scope.id,
    }),
    { status: 403 },
  );
  await assert.rejects(
    groupStagePort(member)('group-pilot-archive-read', {
      groupId: group.groupId,
      head: next.epoch.scope.head,
      id: previous.old.scope.id,
      deviceId: null,
    }),
    { status: 403 },
  );
  const page = next.pages[0]!;
  assert.equal(
    page.grants.some(({ accountId }) => accountId === member.session.accountId),
    false,
  );
  await assert.rejects(
    openGroupArchiveEpoch({
      runtime,
      scope: next.epoch.scope,
      proof: next.proof,
      page,
      publisherKey: owner.device.signing_key(),
      recipient: { accountId: member.session.accountId, deviceId: null },
      seed: memberArchive.seed,
    }),
  );
  const copy = await prepareGroupHistoryCopy({
    epoch: next.epoch,
    sender: owner.device,
    text: 'New group epoch.',
    scope: {
      groupId: group.groupId,
      archiveId: next.epoch.scope.id,
      id: crypto.randomUUID(),
      sender: owner.session.accountId,
      device: owner.session.deviceId,
    },
  });
  await uploadGroupHistoryCopy({
    request: groupStagePort(owner),
    head: next.epoch.scope.head,
    ...copy,
  });
  await assert.rejects(
    openGroupHistoryCopy({
      runtime,
      epoch: previous.old,
      proof: copy.proof,
      bytes: copy.bytes,
      senderKey: owner.device.signing_key(),
    }),
  );
  await assert.rejects(
    openGroupHistoryCopy({
      runtime,
      epoch: { scope: next.epoch.scope, key: previous.old.key },
      proof: copy.proof,
      bytes: copy.bytes,
      senderKey: owner.device.signing_key(),
    }),
    { name: 'OperationError' },
  );
}

async function verifyAuthorizedGroupOpening({
  raw,
  group,
  owner,
  member,
  pool,
}: {
  raw: unknown;
  group: GroupEvent;
  owner: AuthorizedActor;
  member: AuthorizedActor;
  pool: pg.Pool;
}) {
  const directory = (accountId: string) => {
    const user = [owner, member].find(
      ({ session }) => session.accountId === accountId,
    );
    assert.ok(user);
    return Promise.resolve(user.event);
  };
  const authority = {
    group,
    cut: null,
    after: null,
    directory,
    verify: runtime.verify_identity_signature,
  };
  const material = await verifyGroupMaterial(raw, authority);
  assert.equal(material.packages.length, 2);
  assert.equal(material.next, null);
  await assert.rejects(
    verifyGroupMaterial(
      { ...object(raw), cut: await digest('wrong group cut') },
      authority,
    ),
    { status: 409 },
  );
  const roster = new runtime.ConversationRoster();
  const additions = new runtime.ConversationRoster();
  try {
    for (const { record } of material.packages) {
      const { accountId, deviceId, signingKey, keyPackage } = record.body;
      const id = memberIdentity({ accountId, deviceId });
      roster.add_device(id, base64(signingKey, pilotPublicKeyBytes));
      if (
        accountId === owner.session.accountId &&
        deviceId === owner.session.deviceId
      )
        continue;
      additions.add_device(id, base64(signingKey, pilotPublicKeyBytes));
      additions.set_key_package(id, base64(keyPackage, 48 * 1024));
    }
    const { deviceId } = owner.session;
    owner.device.initialize_staged_conversation!(false);
    const stage = owner.device.stage_admission!(additions);
    const tree = owner.device.export_staged_ratchet_tree!();
    const scope: GroupTreeScope = {
      groupId: group.groupId,
      head: await groupEventHash(group),
      cut: material.cut,
      mlsId: encode(owner.device.session_id()),
      sequence: 1,
      previous: null,
      publisher: owner.session.accountId,
      device: deviceId,
    };
    const protectedTree = await sealGroupTree({
      runtime,
      scope,
      tree,
      key: await importTreeKey(
        owner.device.staged_tree_key!(groupTreeContext(scope)),
      ),
    });
    const objects = {
      commit: stage.take_commit(),
      welcome: stage.take_welcome(),
      tree: protectedTree,
    };
    stage.free();
    try {
      const prepared = await prepareGroupStage({
        scope,
        objects,
        device: owner.device,
      });
      const before = await checkGroupQuota(pool, owner, prepared);
      const downloaded = await transferInterruptedStage(
        { owner, member },
        prepared,
        objects,
      );
      const after = await groupLedger(pool, group.groupId);
      assert.equal(after.text, after.total);
      assert.equal(
        Number(after.text) - Number(before.text),
        Number(after.stored) - Number(before.stored),
      );
      assert.equal(
        Number(after.global) - Number(before.global),
        Number(after.stored) - Number(before.stored),
      );
      await joinProtectedGroupStage({
        owner,
        member,
        scope,
        roster,
        downloaded,
      });
      await checkReusableTreeReservation({
        pool,
        owner,
        stage: prepared,
        objects,
      });
      await verifyStagePagination(owner, member, scope, prepared.id);
      return { id: prepared.id, treeBlock: protectedTree.references[0]!.hash };
    } finally {
      protectedTree.layout.dispose();
    }
  } finally {
    roster.free();
    additions.free();
  }
}

/** Exercise numeric chain selection and reader pagination across two-digit stages. */
async function verifyStagePagination(
  owner: AuthorizedActor,
  member: AuthorizedActor,
  opening: GroupTreeScope,
  firstId: string,
) {
  const items = [{ id: firstId, sequence: opening.sequence }];
  for (let sequence = 2; sequence <= 17; sequence++) {
    const scope = { ...opening, sequence, previous: items.at(-1)!.id };
    const objects = {
      commit: owner.device.stage_directory_update!(),
      welcome: null,
    };
    const prepared = await prepareGroupStage({
      scope,
      objects,
      device: owner.device,
    });
    await uploadGroupStage(groupStagePort(owner), prepared, objects);
    owner.device.accept_staged_change!();
    items.push({ id: prepared.id, sequence });
  }
  const reader = groupStagePort(member);
  const scope = { groupId: opening.groupId, head: opening.head };
  assert.deepEqual(
    await reader('group-pilot-stage-list', { ...scope, after: 0 }),
    {
      items: items.slice(0, 16),
      next: 16,
    },
  );
  assert.deepEqual(
    await reader('group-pilot-stage-list', { ...scope, after: 16 }),
    {
      items: items.slice(16),
      next: null,
    },
  );
  const { session } = await latestGroupSession(owner, scope);
  assert.equal(session['id'], items.at(-1)!.id);
  assert.equal(session['sequence'], 17);
}

async function joinProtectedGroupStage(input: {
  owner: AuthorizedActor;
  member: AuthorizedActor;
  scope: GroupTreeScope;
  roster: InstanceType<OpenMlsBindings['ConversationRoster']>;
  downloaded: Awaited<ReturnType<typeof readGroupStage>>;
}) {
  const { owner, member, scope, roster, downloaded } = input;
  assert.ok(downloaded.objects.welcome && downloaded.tree);
  const context = groupTreeContext(scope);
  const layout = await joinProtectedTree({
    device: member.device,
    scope,
    roster,
    welcome: downloaded.objects.welcome,
    delivery: downloaded.tree,
  });
  layout.dispose();
  owner.device.accept_staged_change!();
  assert.deepEqual(
    owner.device.current_tree_key!(context),
    member.device.current_tree_key!(context),
  );
  const text = Uint8Array.of(7, 17);
  assert.deepEqual(
    member.device.receive_from(
      owner.device.send(text),
      memberIdentity({ accountId: scope.publisher, deviceId: scope.device }),
      owner.device.signing_key(),
    ),
    text,
  );
}

async function exerciseGroupMaterial({
  origin,
  groups,
  retention,
  pool,
}: {
  origin: string;
  groups: Database['groups'];
  retention: Database['groupRetention'];
  pool: pg.Pool;
}): Promise<void> {
  const authorize = async () =>
    authorizeDirectory(await actor(origin, Wallet.createRandom()));
  const [owner, member] = await Promise.all([authorize(), authorize()]);
  let ownerArchive: GroupFixtureArchive | undefined;
  let memberArchive: GroupFixtureArchive | undefined;
  try {
    ownerArchive = await readyGroupFixtureDevice(owner);
    memberArchive = await readyGroupFixtureDevice(member);
    const first = await groupFixtureEvent(owner);
    const { head } = await groups.commit(owner, { event: first });
    const scope = { groupId: first.groupId, head };
    await assert.rejects(groupMaterialRequest(member, scope), { status: 403 });
    await changeContact(member, 'configure', {
      mode: 'wallet',
      inviteHash: null,
    });
    await requestConsent(owner, member);
    await acceptConsent(owner, member);
    const target = member.session.accountId;
    const added = await groupFixtureEvent(owner, {
      previous: head,
      event: first,
      target,
      kind: 'add',
    });
    const addedHead = (await groups.commit(owner, { event: added })).head;
    const active = { ...scope, head: addedHead };
    await assert.rejects(groupMaterialRequest(owner, scope), { status: 409 });
    const previous = await checkGroupHistoryRecovery({
      group: added,
      owner,
      member,
      ownerArchive,
      memberArchive,
      pool,
    });
    await Promise.all([bindReadyDevice(owner), bindReadyDevice(member)]);
    const audience = object(await groupMaterialRequest(member, active));
    assert.ok(Array.isArray(audience['packages']));
    assert.equal(audience['packages'].length, 2);
    assert.equal(audience['next'], null);
    const stage = await verifyAuthorizedGroupOpening({
      raw: audience,
      group: added,
      owner,
      member,
      pool,
    });
    const linked = await linkDirectory(origin, member);
    try {
      await recoverGroupHistoryOnLinkedDevice({
        linked,
        owner,
        head: addedHead,
        memberArchive,
        previous,
      });
      const updated = { ...member, directory: linked.directory };
      await assert.rejects(
        groupMaterialRequest(owner, active, audience['cut']),
        {
          status: 409,
          message: 'Experimental group devices changed.',
        },
      );
      await bindReadyDevice(updated);
      const fresh = object(await groupMaterialRequest(owner, active));
      assert.notEqual(fresh['cut'], audience['cut']);
      assert.ok(Array.isArray(fresh['packages']));
      assert.equal(fresh['packages'].length, 2);
      const removed = await groupFixtureEvent(owner, {
        previous: addedHead,
        event: added,
        target,
        kind: 'remove',
      });
      const finalHead = (await groups.commit(owner, { event: removed })).head;
      await checkRemovedGroupHistory({
        group: removed,
        owner,
        member: updated,
        ownerArchive,
        memberArchive,
        previous,
      });
      await assert.rejects(
        groupMaterialRequest(updated, { ...scope, head: finalHead }),
        { status: 403 },
      );
      await assert.rejects(
        groupStagePort(updated)('group-pilot-stage-manifest', {
          ...scope,
          head: finalHead,
          id: stage.id,
        }),
        { status: 403 },
      );
      await assert.rejects(
        groupStagePort(updated)('group-pilot-stage-tree-read', {
          groupId: scope.groupId,
          head: finalHead,
          id: stage.id,
          hash: stage.treeBlock,
        }),
        { status: 403 },
      );
      await clearProtectedGroupFixture({
        owner,
        scope: { groupId: scope.groupId, head: finalHead },
        retention,
        pool,
        anchor: stage.id,
      });
    } finally {
      linked.device.free();
    }
  } finally {
    for (const archive of [ownerArchive, memberArchive]) {
      archive?.credential.fill(0);
      archive?.seed.fill(0);
    }
    owner.device.free();
    member.device.free();
  }
}

/** A wallet or QR sign-in joins the signed directory before it can receive
 * protected keys. The group keeps working, and the next archive includes it. */
async function exerciseUnreadyGroupDevice({
  origin,
  groups,
  pool,
}: {
  origin: string;
  groups: Database['groups'];
  pool: pg.Pool;
}): Promise<void> {
  const authorize = async () =>
    authorizeDirectory(await actor(origin, Wallet.createRandom()));
  const [owner, member] = await Promise.all([authorize(), authorize()]);
  const ownerArchive = await readyGroupFixtureDevice(owner);
  const memberArchive = await readyGroupFixtureDevice(member);
  const seed = crypto.getRandomValues(new Uint8Array(48));
  let linked: AuthorizedActor | undefined;
  try {
    const first = await groupFixtureEvent(owner);
    const { head } = await groups.commit(owner, { event: first });
    await changeContact(member, 'configure', {
      mode: 'wallet',
      inviteHash: null,
    });
    await requestConsent(owner, member);
    await acceptConsent(owner, member);
    const group = await groupFixtureEvent(owner, {
      previous: head,
      event: first,
      target: member.session.accountId,
      kind: 'add',
    });
    await groups.commit(owner, { event: group });
    linked = await linkDirectory(origin, member);
    const updated = { ...member, directory: linked.directory };
    const archives = [
      ownerArchive,
      {
        ...memberArchive,
        earlier: [memberArchive.participant.directory],
        participant: { ...memberArchive.participant, directory: linked.event },
      },
    ];
    const waiting = await checkGroupHistoryRecovery({
      group,
      owner,
      member: updated,
      ownerArchive,
      memberArchive: archives[1]!,
      pool,
    });
    const { deviceId } = linked.session;
    const covers = (prepared: Awaited<ReturnType<typeof fixtureGroupEpoch>>) =>
      prepared.pages.some(({ grants }) =>
        grants.some((grant) => grant.deviceId === deviceId),
      );
    // The account key reads what was sent while the device was not ready.
    await recoverGroupHistoryOnLinkedDevice({
      linked,
      owner,
      head: waiting.old.scope.head,
      memberArchive,
      previous: waiting,
    });
    await bindArchiveUser(linked, seed);
    // A QR-linked device has no account key; its source hands this archive over.
    const handover = object(
      await updated.client.operate({
        operation: 'protected-link-group-page',
        directory: updated.directory,
        device: deviceId,
        after: null,
      }),
    );
    assert.ok(Array.isArray(handover['items']));
    assert.deepEqual(
      handover['items'].map((item) => object(item)['id']),
      [waiting.old.scope.id],
    );
    const port = groupStagePort(owner);
    const { groupId, head: current, cut } = waiting.old.scope;
    assert.equal(
      await port('group-pilot-archive-current', {
        groupId,
        head: current,
        cut,
      }),
      null,
      'An archive without the newly ready device is not reused.',
    );
    const late = await prepareGroupHistoryCopy({
      epoch: waiting.old,
      sender: owner.device,
      text: 'Synthetic text under the previous archive.',
      scope: {
        groupId,
        archiveId: waiting.old.scope.id,
        id: crypto.randomUUID(),
        sender: owner.session.accountId,
        device: owner.session.deviceId,
      },
    });
    await assert.rejects(
      uploadGroupHistoryCopy({ request: port, head: current, ...late }),
      { status: 409 },
    );
    assert.ok(covers(await fixtureGroupEpoch(group, owner, archives)));
  } finally {
    for (const archive of [ownerArchive, memberArchive]) {
      archive.credential.fill(0);
      archive.seed.fill(0);
    }
    for (const user of [owner, member, linked]) user?.device.free();
  }
}

/** A story reaches every contact, including one whose new device cannot
 * receive protected keys yet. */
async function exerciseUnreadyStatusAudience(
  origin: string,
  statuses: Database['statuses'],
): Promise<void> {
  const authorize = async () =>
    authorizeDirectory(await actor(origin, Wallet.createRandom()));
  const [owner, member] = await Promise.all([authorize(), authorize()]);
  const ownerArchive = await readyGroupFixtureDevice(owner);
  const memberArchive = await readyGroupFixtureDevice(member);
  const seed = crypto.getRandomValues(new Uint8Array(48));
  const raw = crypto.getRandomValues(new Uint8Array(32));
  let linked: AuthorizedActor | undefined;
  try {
    await changeContact(member, 'configure', {
      mode: 'wallet',
      inviteHash: null,
    });
    await requestConsent(owner, member);
    await acceptConsent(owner, member);
    linked = await linkDirectory(origin, member);
    const { accountId, deviceId } = linked.session;
    const authority = {
      session: owner.session,
      directory: owner.directory,
      events: [owner.event],
      sign: (statement: string) => sign(owner.identity.signing, statement),
    } as unknown as VaultAuthority;
    const content = {
      iv: encode(new Uint8Array(12)),
      ciphertext: encode(new Uint8Array(32)),
    };
    const draft = async () => {
      const id = crypto.randomUUID();
      await statuses.begin(owner, id, { protected: true });
      // The device store used by `create` exists only in a browser.
      const encryption = Reflect.construct(ProtectedStatusEncryption, [
        runtime,
        owner.device,
        {
          id,
          author: owner.session.accountId,
          deviceId: owner.session.deviceId,
          directory: owner.directory,
          authorityRevision: 1,
          kind: 'text',
          content,
        },
        raw,
      ]) as ProtectedStatusEncryption;
      const recipient = async (user: string, history: DirectoryEvent[]) => {
        const data = object(
          await statuses.recipientDirectory(owner, {
            id,
            accounts: [{ accountId: user, after: 0 }],
          }),
        );
        assert.ok(Array.isArray(data['recovery']));
        return encryption.recipient({
          authority,
          history,
          material: data['recovery'][0],
        });
      };
      return { id, encryption, recipient };
    };
    const history = [memberArchive.participant.directory, linked.event];
    const story = await draft();
    const own = await story.recipient(owner.session.accountId, [owner.event]);
    const waiting = await story.recipient(accountId, history);
    const covers = (envelope: typeof waiting) =>
      envelope.recipient.grants.grants.some(
        (grant) => grant.deviceId === deviceId,
      );
    assert.equal(covers(waiting), false);
    const page = await statuses.append(owner, {
      id: story.id,
      page: 1,
      previous: null,
      envelopes: [own, waiting],
    });
    const ready = object(await statuses.ready(owner, story.id));
    const packet = await story.encryption.publish({
      authority,
      publishedAt: Number(ready['publishedAt']),
      audienceHead: String(object(page)['head']),
    });
    await statuses.publish(owner, packet, () => Promise.resolve());
    // The account key opens what was published while the device was not ready.
    const delivered = object(await statuses.read(linked, story.id));
    const envelope = statusEnvelope(delivered['envelope']);
    assert.ok(envelope.version === 2);
    const root = envelope.recipient.grants.grants.find(
      (grant) => grant.deviceId === null,
    );
    assert.ok(root);
    await withOpenedRecovery(
      {
        runtime,
        capsule: memberArchive.capsule,
        credential: memberArchive.credential,
      },
      (material) => {
        assert.deepEqual(
          runtime.open_archive_key(
            material.seed,
            protectedStatusGrantContext(envelope, envelope.recipient, {
              accountId,
              deviceId: null,
            }),
            base64(root.envelope, 2048),
          ),
          raw,
        );
        return Promise.resolve();
      },
    );
    const next = await draft();
    const outdated = await next.recipient(accountId, history);
    await bindArchiveUser(linked, seed);
    const append = (envelopes: StatusEnvelope[]) =>
      statuses.append(owner, {
        id: next.id,
        page: 1,
        previous: null,
        envelopes,
      });
    await assert.rejects(append([outdated]), { status: 409 });
    const current = await next.recipient(accountId, history);
    assert.ok(covers(current));
    await append([current]);
  } finally {
    for (const archive of [ownerArchive, memberArchive]) {
      archive.credential.fill(0);
      archive.seed.fill(0);
    }
    for (const user of [owner, member, linked]) user?.device.free();
  }
}

/** Every refusal an account without a recovery code meets, and what keeps
 * working for the people around it. */
async function exerciseAccountWithoutCode(
  origin: string,
  database: Pick<Database, 'groups' | 'messages' | 'statuses'>,
): Promise<void> {
  const authorize = async () =>
    authorizeDirectory(await actor(origin, Wallet.createRandom()));
  const [owner, member, outsider, another] = await Promise.all([
    authorize(),
    authorize(),
    authorize(),
    authorize(),
  ]);
  const archives = [
    await readyGroupFixtureDevice(owner),
    await readyGroupFixtureDevice(member),
  ];
  try {
    for (const user of [member, outsider]) {
      await changeContact(user, 'configure', {
        mode: 'wallet',
        inviteHash: null,
      });
      await requestConsent(owner, user);
      await acceptConsent(owner, user);
    }
    await changeContact(another, 'configure', {
      mode: 'wallet',
      inviteHash: null,
    });
    await requestConsent(outsider, another);
    await acceptConsent(outsider, another);
    // The earlier format stays closed even between accounts without a code.
    await assert.rejects(
      database.messages.admit(
        outsider,
        {
          id: crypto.randomUUID(),
          sender: outsider.session.accountId,
          recipient: another.session.accountId,
          deviceId: outsider.session.deviceId,
          senderDirectory: outsider.directory,
        } as MessagePacket,
        await digest('synthetic earlier message'),
      ),
      { status: 409, message: 'A new version is ready.' },
    );
    const missing = {
      status: 409,
      message: 'This person still needs to save their recovery code.',
    };
    await assert.rejects(
      database.groups.commit(outsider, {
        event: await groupFixtureEvent(outsider),
      }),
      { status: 409, message: 'Save your recovery code before messaging.' },
    );
    const event = await groupFixtureEvent(owner);
    const { head } = await database.groups.commit(owner, { event });
    const add = (target: AuthorizedActor) =>
      groupFixtureEvent(owner, {
        previous: head,
        event,
        target: target.session.accountId,
        kind: 'add',
      });
    await assert.rejects(
      add(outsider).then((change) =>
        database.groups.commit(owner, { event: change }),
      ),
      missing,
    );
    const invitation: GroupConsent = {
      version: 1,
      id: crypto.randomUUID(),
      kind: 'invite',
      groupId: event.groupId,
      head,
      actor: owner.session.accountId,
      deviceId: owner.session.deviceId,
      directory: owner.directory,
      authorityRevision: owner.event.revision,
      target: outsider.session.accountId,
      targetDirectory: outsider.directory,
      targetRevision: outsider.event.revision,
      signature: '',
    };
    invitation.signature = await sign(
      owner.identity.signing,
      groupConsentProof(invitation),
    );
    await assert.rejects(database.groups.propose(owner, invitation), missing);
    await database.groups.commit(owner, { event: await add(member) });
    // The message waits for the code and leaves when the account announces it.
    await assert.rejects(
      owner.client.operate({
        operation: 'archive-material',
        peer: outsider.session.accountId,
        directory: owner.directory,
      }),
      {
        status: 409,
        message: 'This person still needs to save their recovery code.',
      },
    );
    const id = crypto.randomUUID();
    await database.statuses.begin(owner, id, { protected: true });
    assert.deepEqual(
      await database.statuses.contactsPage(owner, { id, after: null }),
      { accounts: [member.session.accountId], next: null },
      'A story must reach the contacts who already have a code.',
    );
  } finally {
    for (const archive of archives) {
      archive.credential.fill(0);
      archive.seed.fill(0);
    }
    for (const user of [owner, member, outsider, another]) user.device.free();
  }
}

/** Reads the member's copy with the key the recovery code opens. */
async function openWithAccountKey(input: {
  archive: Awaited<ReturnType<typeof readyGroupFixtureDevice>>;
  publication: ProtectedPublication;
  sender: AuthorizedActor;
  accountId: string;
}): Promise<string> {
  const { archive, publication, sender, accountId } = input;
  const { scope } = publication.manifest;
  let opened = '';
  await withOpenedRecovery(
    { runtime, capsule: archive.capsule, credential: archive.credential },
    async ({ seed }) => {
      opened = await readDirectArchive({
        runtime,
        seed,
        senderKey: sender.participant.signingKey,
        expected: scope,
        accountId,
        record: decodePilotArchive(scope, publication.archive),
      });
    },
  );
  return opened;
}

async function protectedThreadEntry(
  reader: AuthorizedActor,
  peer: AuthorizedActor,
  id: string,
) {
  const page = object(
    await reader.client.operate({
      operation: 'protected-thread',
      directory: reader.directory,
      peer: peer.session.accountId,
      before: null,
    }),
  );
  assert.ok(Array.isArray(page['items']));
  const entry = page['items']
    .map(object)
    .find((item) => object(object(item['manifest'])['scope'])['id'] === id);
  assert.ok(entry, 'The protected conversation omitted a message.');
  return entry;
}

/** A new device never holds back a private conversation or the account's own
 * backup; it opens what it missed with the recovery code. */
async function exercisePendingDirectDevice(origin: string): Promise<void> {
  const authorize = async () =>
    authorizeDirectory(await actor(origin, Wallet.createRandom()));
  const [owner, member] = await Promise.all([authorize(), authorize()]);
  const ownerArchive = await readyGroupFixtureDevice(owner);
  const memberArchive = await readyGroupFixtureDevice(member);
  const seed = crypto.getRandomValues(new Uint8Array(48));
  let linked: AuthorizedActor | undefined;
  try {
    await changeContact(member, 'configure', {
      mode: 'wallet',
      inviteHash: null,
    });
    await requestConsent(owner, member);
    await acceptConsent(owner, member);
    linked = await linkDirectory(origin, member);
    const { deviceId, accountId } = linked.session;
    const current = {
      ...member,
      event: linked.event,
      directory: linked.directory,
    };
    const archiveKeys = {
      sender: ownerArchive.capsule.reference.archiveKey,
      recipient: memberArchive.capsule.reference.archiveKey,
    };
    const pair = { alice: owner, bob: current, archiveKeys };
    const covers = ({ manifest }: ProtectedPublication) =>
      manifest.grants.some((grant) => grant.deviceId === deviceId);

    const { publication: waiting } = await prepareProtectedSend(pair);
    assert.equal(covers(waiting), false);
    await owner.client.operate(publishRequest(waiting));
    await openProtectedCopy({
      user: current,
      seed: memberArchive.seed,
      publication: waiting,
      sender: owner,
    });
    // The member's own pending device does not stop the member from answering.
    const { publication: answer } = await prepareProtectedSend({
      alice: current,
      bob: owner,
      archiveKeys: {
        sender: archiveKeys.recipient,
        recipient: archiveKeys.sender,
      },
    });
    await current.client.operate(publishRequest(answer));
    const backup = object(
      await current.client.operate({
        operation: 'backup-material',
        directory: current.directory,
      }),
    );
    assert.ok(Array.isArray(backup['accesses']));
    assert.deepEqual(
      backup['accesses'].map((access) => archiveAccess(access).body.deviceId),
      [member.session.deviceId],
      'The backup must be sealed for the ready device and the account key.',
    );

    const { publication: missed } = await prepareProtectedSend(pair);
    await owner.client.operate(publishRequest(missed));
    const { publication: outdated } = await prepareProtectedSend(pair);
    await bindArchiveUser(linked, seed);
    await assert.rejects(owner.client.operate(publishRequest(outdated)), {
      status: 409,
    });
    const { publication: next } = await prepareProtectedSend(pair);
    assert.ok(covers(next), 'A ready device must receive its own copy.');

    const { id } = missed.manifest.scope;
    const entry = await protectedThreadEntry(linked, owner, id);
    assert.equal(entry['envelope'], null);
    assert.equal(
      await openWithAccountKey({
        archive: memberArchive,
        publication: missed,
        sender: owner,
        accountId,
      }),
      protectedText,
    );
    assert.equal(
      (await protectedThreadEntry(owner, current, id))['recipient_received'],
      false,
    );
    const receipt = {
      operation: 'acknowledge-protected',
      directory: linked.directory,
      id,
    };
    await assert.rejects(
      linked.client.operate({
        ...receipt,
        hash: await digest('mismatched copy'),
      }),
      { status: 409 },
    );
    assert.deepEqual(
      await linked.client.operate({
        ...receipt,
        hash: await protectedDeliveryHash(missed.manifest),
      }),
      { status: 'received' },
    );
    assert.equal(
      (await protectedThreadEntry(owner, current, id))['recipient_received'],
      true,
      'A message opened with the recovery code was delivered.',
    );
    // What the account already received stays readable after a block.
    await setBlocked(owner, current, true);
    const kept = await protectedThreadEntry(linked, owner, id);
    assert.equal(kept['received'], true);
  } finally {
    for (const archive of [ownerArchive, memberArchive]) {
      archive.credential.fill(0);
      archive.seed.fill(0);
    }
    seed.fill(0);
    for (const user of [owner, member, linked]) user?.device.free();
  }
}

async function bindTestPackagePool(user: AuthorizedActor, count: number) {
  const bindings = await Promise.all(
    Array.from({ length: count }, () =>
      bindPilotDevice(
        {
          session: user.session,
          directory: user.directory,
          sign: (statement) => sign(user.identity.signing, statement),
        },
        user.device,
      ),
    ),
  );
  const request = {
    operation: 'device-package-pool',
    directory: user.directory,
    known: [],
    bindings,
  };
  const first = packageStatus(await user.client.operate(request));
  assert.deepEqual(packageStatus(await user.client.operate(request)), first);
  return first;
}

function packageStatus(raw: unknown) {
  const response = object(raw);
  const active = response['active'];
  const consumed = response['consumed'];
  assert.ok(
    Array.isArray(active) && active.every((value) => typeof value === 'string'),
  );
  assert.ok(
    Array.isArray(consumed) &&
      consumed.every((value) => typeof value === 'string'),
  );
  return { active, consumed };
}

async function fixturePackageStatus(user: AuthorizedActor, known: string[]) {
  return packageStatus(
    await user.client.operate({
      operation: 'device-package-pool',
      directory: user.directory,
      known,
      bindings: [],
    }),
  );
}

function independentDevice(user: AuthorizedActor): AuthorizedActor {
  const snapshot = user.device.export_device_for_sealing!();
  try {
    return {
      ...user,
      device: runtime.DirectDevice.restore_device!(
        memberIdentity(user.session),
        user.device.signing_key(),
        snapshot,
      ),
    };
  } finally {
    snapshot.fill(0);
  }
}

function independentProtectedPair(
  owner: AuthorizedActor,
  member: AuthorizedActor,
  ownerArchive: GroupFixtureArchive,
  memberArchive: GroupFixtureArchive,
): ProtectedPair {
  return {
    alice: independentDevice(owner),
    bob: independentDevice(member),
    archiveKeys: {
      sender: ownerArchive.capsule.reference.archiveKey,
      recipient: memberArchive.capsule.reference.archiveKey,
    },
  };
}

async function consumeSecondPackage(input: ProtectedPair, used: string) {
  const { publication, confirmOpening } = await prepareProtectedSend(input);
  assert.equal(publication.manifest.version, 2);
  assert.ok(confirmOpening);
  const offered = liveRosterMember(
    publication.manifest.roster,
    input.bob.session,
  );
  assert.ok(offered?.packageHash);
  assert.notEqual(offered.packageHash, used);
  const hash = await protectedDeliveryHash(publication.manifest);
  const request = publishRequest(publication);
  assert.deepEqual(await input.alice.client.operate(request), { hash });
  assert.deepEqual(await input.alice.client.operate(request), { hash });
  confirmOpening(hash);
  const opened = await joinProtectedOpening(input, publication.manifest.scope);
  assert.equal(opened.text, protectedText);
}

async function exerciseSignedGroupMembership(
  origin: string,
  groups: Database['groups'],
) {
  const wallet = Wallet.createRandom();
  const authorizedOwner = await authorizeDirectory(await actor(origin, wallet));
  // The member's account is signed in on the owner's installation.
  const member = await authorizeDirectory(
    await actor(
      origin,
      Wallet.createRandom(),
      authorizedOwner.session.deviceId,
    ),
  );
  const owner = { ...authorizedOwner, wallet };
  let ownerArchive: GroupFixtureArchive | undefined;
  let memberArchive: GroupFixtureArchive | undefined;
  try {
    ownerArchive = await readyGroupFixtureDevice(owner);
    memberArchive = await readyGroupFixtureDevice(member);
    await bindReadyDevice(owner);
    const offered = await bindTestPackagePool(member, 3);
    assert.equal(offered.active.length, 3);
    const first = await groupFixtureEvent(owner);
    const { head } = await groups.commit(owner, { event: first });
    await changeContact(member, 'configure', {
      mode: 'wallet',
      inviteHash: null,
    });
    await requestConsent(owner, member);
    await acceptConsent(owner, member);
    const added = await groupFixtureEvent(owner, {
      previous: head,
      event: first,
      target: member.session.accountId,
      kind: 'add',
    });
    const opening = {
      groupId: added.groupId,
      head: (await groups.commit(owner, { event: added })).head,
    };
    const material = await verifyGroupMaterial(
      await groupMaterialRequest(owner, opening),
      {
        group: added,
        cut: null,
        after: null,
        verify: runtime.verify_identity_signature,
        directory: (accountId) =>
          Promise.resolve(
            accountId === owner.session.accountId ? owner.event : member.event,
          ),
      },
    );
    const direct = independentProtectedPair(
      owner,
      member,
      ownerArchive,
      memberArchive,
    );
    try {
      const stage = await publishSignedOpening({
        owner,
        member,
        material,
        scope: opening,
      });
      const archive = await fixtureGroupEpoch(added, owner, [
        ownerArchive,
        memberArchive,
      ]);
      await checkLiveGroupHistory({
        owner,
        member,
        memberArchive,
        archive,
        stage: stage.prepared,
      });
      const available = object(await groupMaterialRequest(owner, opening));
      assert.ok(Array.isArray(available['packages']));
      assert.equal(
        available['packages'].length,
        2,
        'A second member KeyPackage must remain available after group admission.',
      );
      const pendingAudience = object(
        await owner.client.operate({
          operation: 'group-pilot-material',
          directory: owner.directory,
          ...opening,
          cut: null,
          after: null,
          excludeAdmitted: true,
        }),
      );
      assert.deepEqual(pendingAudience['packages'], []);
      assert.equal(pendingAudience['next'], null);
      const used = stage.added.packageHash;
      const afterGroup = await fixturePackageStatus(member, offered.active);
      assert.deepEqual(afterGroup.consumed, [used]);
      await consumeSecondPackage(direct, used);
      const afterDirect = await fixturePackageStatus(member, offered.active);
      assert.equal(afterDirect.consumed.length, 2);
      assert.equal(afterDirect.active.length, 1);
      assert.equal(
        (await fixturePackageStatus(owner, offered.active)).consumed.length,
        0,
      );
      const linked = await linkDirectory(origin, member);
      try {
        await assert.rejects(fixturePackageStatus(member, offered.active), {
          status: 409,
        });
        const updated = {
          ...member,
          directory: linked.directory,
          event: linked.event,
        };
        const rotated = await fixturePackageStatus(updated, offered.active);
        assert.equal(rotated.active.length, 0);
        assert.equal(rotated.consumed.length, 2);
        const replenished = await bindTestPackagePool(updated, 8);
        assert.equal(replenished.active.length, 8);
        assert.deepEqual(await bindTestPackagePool(updated, 1), replenished);
        const renewed = await publishSignedDirectoryRefresh({
          owner,
          member: updated,
          previous: stage,
          scope: opening,
        });
        const removed = await groupFixtureEvent(owner, {
          previous: opening.head,
          event: added,
          target: member.session.accountId,
          kind: 'remove',
        });
        const finalHead = (await groups.commit(owner, { event: removed })).head;
        const final = { groupId: opening.groupId, head: finalHead };
        const cut = object(await groupMaterialRequest(owner, final))['cut'];
        assert.ok(typeof cut === 'string');
        const last = await publishSignedRemoval({
          owner,
          member: updated,
          previous: renewed,
          scope: { ...final, cut },
        });
        await checkGroupSessionReplacement(origin, owner, last, final);
      } finally {
        linked.device.free();
      }
    } finally {
      direct.alice.device.free();
      direct.bob.device.free();
    }
  } finally {
    for (const archive of [ownerArchive, memberArchive]) {
      archive?.seed.fill(0);
      archive?.credential.fill(0);
    }
    owner.device.free();
    member.device.free();
  }
}

async function checkLiveGroupHistory(input: {
  owner: AuthorizedActor;
  member: AuthorizedActor;
  memberArchive: GroupFixtureArchive;
  archive: Awaited<ReturnType<typeof fixtureGroupEpoch>>;
  stage: PreparedGroupStage;
}) {
  const { owner, member, memberArchive, archive, stage } = input;
  const epoch = archive.epoch;
  const text = 'l'.repeat(groupTextBytes);
  const copy = await prepareGroupHistoryCopy({
    epoch,
    sender: owner.device,
    text,
    scope: {
      groupId: epoch.scope.groupId,
      archiveId: epoch.scope.id,
      id: crypto.randomUUID(),
      sender: owner.session.accountId,
      device: owner.session.deviceId,
    },
    live: { stage: stage.id, mlsId: stage.proof.manifest.mlsId },
  });
  assert.ok(copy.proof.manifest.version === 2);
  assert.ok(
    base64(copy.proof.manifest.live.packet, 48 * 1024).length < 8 * 1024,
  );
  const request = groupStagePort(owner);
  await uploadGroupHistoryCopy({ request, head: epoch.scope.head, ...copy });
  await uploadGroupHistoryCopy({ request, head: epoch.scope.head, ...copy });
  const downloaded = await readGroupHistoryCopy({
    request: groupStagePort(member),
    scope: {
      groupId: epoch.scope.groupId,
      head: epoch.scope.head,
      id: copy.proof.manifest.scope.id,
    },
    runtime,
    sender: () => Promise.resolve(owner.device.signing_key()),
  });
  const live = {
    runtime,
    epoch: epoch.scope,
    ...downloaded,
    senderKey: owner.device.signing_key(),
    device: member.device,
  };
  assert.equal(await openLiveGroupHistoryCopy(live), text);
  await assert.rejects(openLiveGroupHistoryCopy(live));
  const result = object(
    await groupStagePort(member)('group-pilot-archive-read', {
      groupId: epoch.scope.groupId,
      head: epoch.scope.head,
      id: epoch.scope.id,
      deviceId: member.session.deviceId,
    }),
  );
  const offline = await openGroupArchiveEpoch({
    runtime,
    scope: epoch.scope,
    proof: result['proof'],
    page: result['page'],
    recipient: member.session,
    publisherKey: await verifyFixturePublisher(
      owner,
      result['publisherAccess'],
    ),
    seed: memberArchive.seed,
  });
  assert.equal(
    await openGroupHistoryCopy({
      runtime,
      epoch: offline,
      ...downloaded,
      senderKey: owner.device.signing_key(),
    }),
    text,
  );
}

async function publishSignedOpening(input: {
  owner: AuthorizedActor;
  member: AuthorizedActor;
  material: Awaited<ReturnType<typeof verifyGroupMaterial>>;
  scope: { groupId: string; head: string };
}) {
  const { owner, member, material } = input;
  const entry = material.packages.find(
    ({ record }) =>
      record.body.accountId === member.session.accountId &&
      record.body.deviceId === member.session.deviceId,
  );
  assert.ok(entry);
  const host = {
    accountId: owner.session.accountId,
    deviceId: owner.session.deviceId,
    keyHash: await digest(encode(owner.device.signing_key())),
  };
  const added = {
    accountId: member.session.accountId,
    deviceId: member.session.deviceId,
    keyHash: await digest(entry.record.body.signingKey),
    packageHash: entry.hash,
  };
  const change = await prepareGroupMembershipChange({
    current: [],
    host,
    additions: [added],
    removals: [],
  });
  const additions = new runtime.ConversationRoster();
  try {
    additions.add_device(memberIdentity(added), member.device.signing_key());
    additions.set_key_package(
      memberIdentity(added),
      base64(entry.record.body.keyPackage, 48 * 1024),
    );
    owner.device.initialize_staged_conversation!(false);
    const staged = owner.device.stage_admission!(additions);
    const scope: GroupTreeScope = {
      ...input.scope,
      cut: material.cut,
      mlsId: encode(owner.device.session_id()),
      sequence: 1,
      previous: null,
      publisher: owner.session.accountId,
      device: owner.session.deviceId,
    };
    const tree = await sealGroupTree({
      runtime,
      scope,
      tree: owner.device.export_staged_ratchet_tree!(),
      key: await importTreeKey(
        owner.device.staged_tree_key!(groupTreeContext(scope)),
      ),
    });
    const objects = {
      commit: staged.take_commit(),
      welcome: staged.take_welcome(),
      tree,
    };
    staged.free();
    try {
      const wrong = await prepareGroupStage({
        scope,
        objects,
        device: owner.device,
        change: { ...change, rosterHash: await digest('wrong roster') },
      });
      await assert.rejects(
        groupStagePort(owner)('group-pilot-stage-reserve', {
          proof: wrong.proof,
        }),
        { status: 409 },
      );
      const prepared = await prepareGroupStage({
        scope,
        objects,
        device: owner.device,
        change,
      });
      const downloaded = await transferInterruptedStage(
        { owner, member },
        prepared,
        objects,
      );
      assert.ok(downloaded.manifest.version === 3);
      const members = await readGroupMembershipRoster({
        request: groupStagePort(member),
        scope: { groupId: scope.groupId, head: scope.head, id: prepared.id },
        manifest: downloaded.manifest,
        verify: async (entry, key, access) => {
          const expected =
            entry.accountId === owner.session.accountId ? owner : member;
          assert.equal(entry.deviceId, expected.session.deviceId);
          assert.deepEqual(key, await verifyFixturePublisher(expected, access));
        },
      });
      await joinSignedGroupStage({ owner, member, scope, downloaded, members });
      return { prepared, host, added };
    } finally {
      tree.layout.dispose();
    }
  } finally {
    additions.free();
  }
}

async function joinSignedGroupStage(input: {
  owner: AuthorizedActor;
  member: AuthorizedActor;
  scope: GroupTreeScope;
  downloaded: Awaited<ReturnType<typeof readGroupStage>>;
  members: Awaited<ReturnType<typeof readGroupMembershipRoster>>;
}) {
  const roster = new runtime.ConversationRoster();
  try {
    for (const entry of input.members)
      roster.add_device(memberIdentity(entry), entry.signingKey);
    await joinProtectedGroupStage({ ...input, roster });
  } finally {
    roster.free();
  }
}

async function publishSignedDirectoryRefresh(input: {
  owner: AuthorizedActor;
  member: AuthorizedActor;
  previous: Awaited<ReturnType<typeof publishSignedOpening>>;
  scope: { groupId: string; head: string };
}) {
  const { owner, member, previous } = input;
  const { manifest } = previous.prepared.proof;
  const change = await prepareGroupMembershipChange({
    current: [previous.host, previous.added],
    host: null,
    additions: [],
    removals: [],
  });
  const scope = {
    ...input.scope,
    cut: manifest.cut,
    mlsId: manifest.mlsId,
    sequence: manifest.sequence + 1,
    previous: previous.prepared.id,
    publisher: owner.session.accountId,
    device: owner.session.deviceId,
  };
  const commit = owner.device.stage_directory_update!();
  const objects = { commit, welcome: null };
  const redundant = await prepareGroupStage({
    scope,
    objects,
    device: owner.device,
    change,
  });
  await assert.rejects(
    groupStagePort(owner)('group-pilot-stage-reserve', {
      proof: redundant.proof,
    }),
    { status: 409 },
  );
  const cut = object(await groupMaterialRequest(owner, input.scope))['cut'];
  assert.ok(typeof cut === 'string' && cut !== scope.cut);
  const prepared = await prepareGroupStage({
    scope: { ...scope, cut },
    objects,
    device: owner.device,
    change,
  });
  await uploadGroupStage(groupStagePort(owner), prepared, objects);
  owner.device.accept_staged_change!();
  const empty = new runtime.ConversationRoster();
  try {
    member.device.apply_staged_change!(
      commit,
      memberIdentity(owner.session),
      owner.device.signing_key(),
      empty,
      empty,
    );
    const message = Uint8Array.of(1, 2, 3);
    assert.deepEqual(
      member.device.receive_from(
        owner.device.send(message),
        memberIdentity(owner.session),
        owner.device.signing_key(),
      ),
      message,
    );
  } finally {
    empty.free();
  }
  return { ...previous, prepared };
}

async function publishSignedRemoval(input: {
  owner: AuthorizedActor;
  member: AuthorizedActor;
  previous: Awaited<ReturnType<typeof publishSignedOpening>>;
  scope: { groupId: string; head: string; cut: string };
}) {
  const { owner, member, previous } = input;
  const { host, added } = previous;
  const removal = {
    accountId: added.accountId,
    deviceId: added.deviceId,
    keyHash: added.keyHash,
  };
  const change = await prepareGroupMembershipChange({
    current: [host, removal],
    host: null,
    additions: [],
    removals: [removal],
  });
  const removals = new runtime.ConversationRoster();
  const empty = new runtime.ConversationRoster();
  removals.add_device(memberIdentity(removal), member.device.signing_key());
  try {
    const commit = owner.device.stage_removal!(removals);
    const scope = {
      ...input.scope,
      mlsId: previous.prepared.proof.manifest.mlsId,
      sequence: previous.prepared.proof.manifest.sequence + 1,
      previous: previous.prepared.id,
      publisher: owner.session.accountId,
      device: owner.session.deviceId,
    };
    const objects = { commit, welcome: null };
    const prepared = await prepareGroupStage({
      scope,
      objects,
      device: owner.device,
      change,
    });
    await uploadGroupStage(groupStagePort(owner), prepared, objects);
    owner.device.accept_staged_change!();
    await assert.rejects(
      groupStagePort(member)('group-pilot-stage-roster', {
        groupId: scope.groupId,
        head: scope.head,
        id: prepared.id,
        after: null,
      }),
      { status: 403 },
    );
    member.device.apply_staged_change!(
      commit,
      memberIdentity(owner.session),
      owner.device.signing_key(),
      empty,
      removals,
    );
    assert.throws(() => member.device.send(Uint8Array.of(9)));
    const downgrade = await prepareGroupStage({
      scope: { ...scope, sequence: scope.sequence + 1, previous: prepared.id },
      objects,
      device: owner.device,
    });
    await assert.rejects(
      groupStagePort(owner)('group-pilot-stage-reserve', {
        proof: downgrade.proof,
      }),
      { status: 409 },
    );
    return prepared;
  } finally {
    empty.free();
    removals.free();
  }
}

async function latestGroupSession(
  user: AuthorizedActor,
  scope: { groupId: string; head: string },
) {
  const raw = object(
    await user.client.operate({
      operation: 'group-pilot-material',
      directory: user.directory,
      ...scope,
      cut: null,
      after: null,
      excludeAdmitted: true,
    }),
  );
  return { cut: fingerprint(raw['cut']), session: object(raw['session']) };
}

async function checkGroupSessionReplacement(
  origin: string,
  owner: AuthorizedActor & { wallet: TestWallet },
  previous: PreparedGroupStage,
  scope: { groupId: string; head: string },
) {
  const replacement = await linkDirectory(origin, owner);
  const seed = crypto.getRandomValues(new Uint8Array(48));
  try {
    await bindArchiveUser(replacement, seed);
    const before = await latestGroupSession(replacement, scope);
    assert.equal(before.session['hasAuthorizedMembers'], true);
    replacement.device.initialize_staged_conversation!(false);
    const host = {
      accountId: replacement.session.accountId,
      deviceId: replacement.session.deviceId,
      keyHash: await digest(encode(replacement.device.signing_key())),
    };
    const change = await prepareGroupMembershipChange({
      current: [],
      host,
      additions: [],
      removals: [],
    });
    const objects = {
      commit: replacement.device.stage_directory_update!(),
      welcome: null,
    };
    const next = {
      ...scope,
      cut: before.cut,
      mlsId: encode(replacement.device.session_id()),
      sequence: previous.proof.manifest.sequence + 1,
      previous: previous.id,
      publisher: host.accountId,
      device: host.deviceId,
    };
    const premature = await prepareGroupStage({
      scope: next,
      objects,
      device: replacement.device,
      change,
    });
    await assert.rejects(
      groupStagePort(replacement)('group-pilot-stage-reserve', {
        proof: premature.proof,
      }),
      { status: 409 },
    );
    const confirmed = {
      ...replacement,
      session: await replacement.client.login(
        owner.wallet,
        replacement.session.deviceId,
      ),
    };
    const current = await revokeArchiveDevice(
      confirmed,
      owner.session.deviceId,
    );
    const lost = await latestGroupSession(current, scope);
    assert.equal(lost.session['hasAuthorizedMembers'], false);
    const prepared = await prepareGroupStage({
      scope: { ...next, cut: lost.cut },
      objects,
      device: current.device,
      change,
    });
    await uploadGroupStage(groupStagePort(current), prepared, objects);
    current.device.accept_staged_change!();
    const accepted = await latestGroupSession(current, scope);
    assert.equal(accepted.session['id'], prepared.id);
    assert.equal(accepted.session['hasAuthorizedMembers'], true);
    assert.notEqual(accepted.session['mlsId'], previous.proof.manifest.mlsId);
    await assert.rejects(
      groupStagePort(owner)('group-pilot-stage-list', { ...scope, after: 0 }),
      { status: 401 },
    );
    const members = object(
      await groupStagePort(current)('group-pilot-stage-roster', {
        ...scope,
        id: prepared.id,
        after: null,
      }),
    );
    assert.ok(Array.isArray(members['members']));
    assert.equal(members['members'].length, 1);
    assert.equal(
      object(members['members'][0])['deviceId'],
      current.session.deviceId,
    );
  } finally {
    seed.fill(0);
    replacement.device.free();
  }
}

async function exerciseMixedDelivery(
  input: ProtectedPair & {
    offline: AuthorizedActor;
    offlineSeed: Uint8Array<ArrayBuffer>;
  },
) {
  const { alice, bob, offline, offlineSeed } = input;
  await bindReadyDevice(bob);
  const { publication, confirmOpening } = await prepareProtectedSend(input);
  assert.ok(confirmOpening);
  const { manifest, live } = publication;
  assert.equal(manifest.version, 2);
  assert.ok(live);
  const { scope, roster } = manifest;
  assert.deepEqual(
    roster.members.map(({ deviceId }) => deviceId),
    [alice.session.deviceId, bob.session.deviceId],
  );
  const request = { operation: 'publish-protected', publication };
  await assert.rejects(
    alice.client.operate(
      publishRequest(
        await signedManifest(alice, publication, {
          ...manifest,
          scope: { ...scope, suite: 'openmls-draft-0052-v1' as never },
        }),
      ),
    ),
    { status: 400, message: 'Invalid experimental suite.' },
  );
  await assert.rejects(
    alice.client.operate({
      ...request,
      publication: {
        ...publication,
        live: { ...live, message: encode(Uint8Array.of(1)) },
      },
    }),
    { status: 400 },
  );
  const stale = await digest('stale package reference');
  const changed = {
    ...manifest,
    roster: {
      ...roster,
      members: roster.members.map((member) =>
        member.packageHash === null
          ? member
          : { ...member, packageHash: stale },
      ),
    },
  };
  const signature = encode(
    alice.device.sign_statement(
      protectedDeliveryStatement(await protectedDeliveryHash(changed)),
    ),
  );
  await assert.rejects(
    alice.client.operate({
      ...request,
      publication: { ...publication, manifest: changed, signature },
    }),
    { status: 409 },
  );
  await assert.rejects(bob.client.operate(protectedRequest(bob, scope.id)), {
    status: 404,
  });
  const hash = await protectedDeliveryHash(manifest);
  const receipt = object(await alice.client.operate(request));
  assert.deepEqual(receipt, { hash });
  assert.throws(() => confirmOpening(stale), /receipt does not match/u);
  const senderSession = confirmOpening(String(receipt['hash']));
  assert.deepEqual(await alice.client.operate(request), { hash });
  const { session: recipientSession, ...opened } = await joinProtectedOpening(
    input,
    scope,
  );
  assert.deepEqual(opened, { text: protectedText, hash });
  assert.deepEqual(alice.device.session_id(), bob.device.session_id());
  assert.deepEqual(
    await bob.client.operate({
      operation: 'acknowledge-protected',
      id: scope.id,
      directory: bob.directory,
      hash,
    }),
    { status: 'received' },
  );
  assert.equal(
    protectedDelivery(
      await offline.client.operate(protectedRequest(offline, scope.id)),
    ).live,
    undefined,
  );
  await openProtectedCopy({
    user: offline,
    seed: offlineSeed,
    publication,
    sender: alice,
  });
  const material = object(
    await alice.client.operate({
      operation: 'archive-material',
      peer: bob.session.accountId,
      directory: alice.directory,
    }),
  );
  assert.deepEqual(material['packages'], []);
  return { id: scope.id, hash, senderSession, recipientSession, publication };
}

async function joinProtectedOpening(
  { alice, bob }: ProtectedPair,
  scope: ConversationScope,
) {
  return readLiveConversation({
    runtime,
    device: bob.device,
    accountDevice: bob.session,
    scope,
    senderKey: alice.participant.signingKey,
    delivery: await bob.client.operate(protectedRequest(bob, scope.id)),
  });
}

function publishRequest(publication: ProtectedPublication) {
  return { operation: 'publish-protected', publication };
}

async function signedManifest(
  sender: AuthorizedActor,
  publication: ProtectedPublication,
  manifest: ProtectedManifest,
): Promise<ProtectedPublication> {
  const hash = await protectedDeliveryHash(manifest);
  const signature = encode(
    sender.device.sign_statement(protectedDeliveryStatement(hash)),
  );
  return { ...publication, manifest, signature };
}

type MixedPair = ProtectedPair & {
  offline: AuthorizedActor;
  offlineSeed: Uint8Array<ArrayBuffer>;
};
type AcceptedOpening = Awaited<ReturnType<typeof exerciseMixedDelivery>>;

async function exerciseLiveReply(input: MixedPair, opening: AcceptedOpening) {
  const { alice, bob, offline } = input;
  const reverse: ProtectedPair = {
    alice: bob,
    bob: alice,
    archiveKeys: {
      sender: input.archiveKeys.recipient,
      recipient: input.archiveKeys.sender,
    },
  };
  const text = 'Synthetic recipient reply in the established MLS group.';
  const { publication } = await prepareProtectedSend(reverse, {
    session: opening.recipientSession,
    text,
  });
  const { manifest, live } = publication;
  assert.equal(manifest.version, 3);
  assert.ok(live && live.welcome === null);
  assert.deepEqual(manifest.opening, { id: opening.id, hash: opening.hash });
  const { publication: nonMember } = await prepareProtectedSend({
    ...reverse,
    alice: offline,
  });
  const signedByNonMember = await signedManifest(
    offline,
    { ...nonMember, live },
    {
      ...nonMember.manifest,
      version: 3,
      opening: manifest.opening,
      packetHash: manifest.packetHash,
    },
  );
  await assert.rejects(
    offline.client.operate(publishRequest(signedByNonMember)),
    { status: 409, message: /requires a new opening/u },
  );

  const invalidOpening = await signedManifest(bob, publication, {
    ...manifest,
    opening: { ...manifest.opening, hash: await digest('wrong opening') },
  });
  await assert.rejects(bob.client.operate(publishRequest(invalidOpening)), {
    status: 409,
  });
  await assert.rejects(
    bob.client.operate(
      publishRequest({
        ...publication,
        live: { ...live, message: encode(Uint8Array.of(1)) },
      }),
    ),
    { status: 400 },
  );
  const hash = await protectedDeliveryHash(manifest);
  const receipts = await Promise.all([
    bob.client.operate(publishRequest(publication)),
    bob.client.operate(publishRequest(publication)),
  ]);
  assert.deepEqual(receipts, [{ hash }, { hash }]);
  const delivery = protectedDelivery(
    await alice.client.operate(protectedRequest(alice, manifest.scope.id)),
  );
  const read = { scope: manifest.scope, delivery };
  await assert.rejects(
    opening.senderSession.read({
      ...read,
      delivery: {
        ...delivery,
        manifest: invalidOpening.manifest,
        signature: invalidOpening.signature,
      },
    }),
    /differs from its opening/u,
  );
  assert.deepEqual(await opening.senderSession.read(read), { text, hash });
  await assert.rejects(
    opening.senderSession.read(read),
    /authentication or replay/u,
  );

  const { publication: replay } = await prepareProtectedSend(reverse);
  const replayed = await signedManifest(
    bob,
    { ...replay, live },
    {
      ...replay.manifest,
      version: 3,
      opening: manifest.opening,
      packetHash: manifest.packetHash,
    },
  );
  await assert.rejects(bob.client.operate(publishRequest(replayed)), {
    status: 409,
    message: /already published/u,
  });
  await assert.rejects(
    alice.client.operate(protectedRequest(alice, replayed.manifest.scope.id)),
    { status: 404 },
  );
}

async function exerciseLiveFollowUp(
  input: MixedPair,
  opening: AcceptedOpening,
) {
  const { alice, bob, offline, offlineSeed } = input;
  const text = 'Synthetic follow-up from the original sender.';
  const { publication } = await prepareProtectedSend(input, {
    session: opening.senderSession,
    text,
  });
  const { manifest } = publication;
  assert.equal(manifest.version, 3);
  assert.equal(publication.live?.welcome, null);
  const hash = await protectedDeliveryHash(manifest);
  assert.deepEqual(await alice.client.operate(publishRequest(publication)), {
    hash,
  });
  const { scope } = manifest;
  const delivery = await bob.client.operate(protectedRequest(bob, scope.id));
  assert.deepEqual(await opening.recipientSession.read({ scope, delivery }), {
    text,
    hash,
  });
  assert.equal(
    protectedDelivery(
      await offline.client.operate(protectedRequest(offline, scope.id)),
    ).live,
    undefined,
  );
  await openProtectedCopy({
    user: offline,
    seed: offlineSeed,
    publication,
    sender: alice,
    text,
  });
}

async function exerciseRenewedOpening(
  input: ProtectedPair,
  previous: AcceptedOpening,
  recipientSeed: Uint8Array<ArrayBuffer>,
) {
  const { alice, bob } = input;
  const oldGroup = alice.device.session_id();
  const inviterKey = alice.device.signing_key();
  const memberKey = bob.device.signing_key();
  const directories = { sender: alice.event, recipient: bob.event };
  await Promise.all([
    previous.senderSession.retireForDirectoryChange(directories),
    previous.recipientSession.retireForDirectoryChange(directories),
  ]);
  await bindReadyDevice(bob);
  const { publication, confirmOpening } = await prepareProtectedSend(input);
  const { manifest } = publication;
  assert.equal(manifest.version, 2);
  assert.ok(confirmOpening);
  assert.deepEqual(
    manifest.roster.members.map(({ deviceId }) => deviceId),
    [alice.session.deviceId, bob.session.deviceId],
  );
  const hash = await protectedDeliveryHash(manifest);
  const receipt = object(
    await alice.client.operate(publishRequest(publication)),
  );
  assert.deepEqual(receipt, { hash });
  const senderSession = confirmOpening(String(receipt['hash']));
  const joined = await joinProtectedOpening(input, manifest.scope);
  assert.equal(joined.text, protectedText);
  assert.equal(joined.hash, hash);
  assert.notDeepEqual(alice.device.session_id(), oldGroup);
  assert.deepEqual(alice.device.session_id(), bob.device.session_id());
  assert.deepEqual(alice.device.signing_key(), inviterKey);
  assert.deepEqual(bob.device.signing_key(), memberKey);
  await assert.rejects(
    previous.senderSession.retireForDirectoryChange(directories),
    /group changed before retirement/u,
  );

  const { publication: followUp } = await prepareProtectedSend(input, {
    session: senderSession,
    text: 'Synthetic follow-up after MLS renewal.',
  });
  assert.equal(followUp.manifest.version, 3);
  assert.deepEqual(followUp.manifest.opening, { id: manifest.scope.id, hash });
  const nextHash = await protectedDeliveryHash(followUp.manifest);
  assert.deepEqual(await alice.client.operate(publishRequest(followUp)), {
    hash: nextHash,
  });
  const nextScope = followUp.manifest.scope;
  const delivery = await bob.client.operate(
    protectedRequest(bob, nextScope.id),
  );
  assert.deepEqual(await joined.session.read({ scope: nextScope, delivery }), {
    text: 'Synthetic follow-up after MLS renewal.',
    hash: nextHash,
  });
  await openProtectedCopy({
    user: bob,
    seed: recipientSeed,
    publication: previous.publication,
    sender: alice,
  });
}

async function revokeArchiveDevice(
  source: AuthorizedActor,
  deviceId: string,
): Promise<AuthorizedActor> {
  const ring = freshKeyring(source.session.accountId, source.ring);
  const event = await prepareEvent({
    accountId: source.session.accountId,
    previous: source.event,
    kind: 'revoke',
    signer: source.session.deviceId,
    signing: source.identity.signing,
    root: source.recovery.root,
    identities: remainingIdentities(source.event, deviceId),
    ring,
    profile: null,
  });
  await source.client.post('/api/account/devices/commit', {
    event,
    profile: null,
  });
  return { ...source, event, ring, directory: await eventHash(event) };
}

async function protectedPublicationScenarios(input: {
  alice: AuthorizedActor;
  bob: AuthorizedActor;
  offline: AuthorizedActor;
  offlineSeed: Uint8Array<ArrayBuffer>;
  recipientSeed: Uint8Array<ArrayBuffer>;
  archiveKeys: { sender: string; recipient: string };
  fresh: Actor;
  recover: (publication: ProtectedPublication) => Promise<void>;
}) {
  const { alice, bob, offline, offlineSeed, fresh } = input;
  const { publication } = await prepareProtectedSend(input);
  const { scope } = publication.manifest;
  const hash = await protectedDeliveryHash(publication.manifest);
  const request = { operation: 'publish-protected', publication };
  // Even a sender-signed publication cannot omit a device in the active directory.
  const manifest = {
    ...publication.manifest,
    grants: publication.manifest.grants.filter(
      ({ deviceId }) => deviceId !== offline.session.deviceId,
    ),
  };
  const envelopes = publication.envelopes.filter(
    (_, index) =>
      publication.manifest.grants[index]?.deviceId !== offline.session.deviceId,
  );
  const signature = encode(
    alice.device.sign_statement(
      protectedDeliveryStatement(await protectedDeliveryHash(manifest)),
    ),
  );
  await assert.rejects(
    alice.client.operate({
      ...request,
      publication: { ...publication, manifest, envelopes, signature },
    }),
    { status: 409 },
  );
  assert.deepEqual(await alice.client.operate(request), { hash });
  assert.deepEqual(await alice.client.operate(request), { hash });
  await assertProtectedThread({ reader: alice, peer: bob, publication });
  await assertProtectedThread({ reader: offline, peer: alice, publication });
  await assert.rejects(fresh.client.operate(protectedRequest(bob, scope.id)), {
    status: 409,
  });
  const inbox = {
    operation: 'protected-inbox',
    directory: offline.directory,
    after: '0',
  };
  assert.deepEqual(await offline.client.operate(inbox), {
    ids: [scope.id],
    next: null,
  });
  await setBlocked(alice, bob, true);
  assert.deepEqual(await offline.client.operate(inbox), {
    ids: [],
    next: null,
  });
  await assert.rejects(
    offline.client.operate(protectedRequest(offline, scope.id)),
    { status: 423 },
  );
  await assert.rejects(
    fresh.client.operate({ operation: 'protected-history', id: scope.id }),
    { status: 423 },
  );
  await setBlocked(alice, bob, false);
  await requestConsent(alice, bob);
  await acceptConsent(alice, bob);
  await input.recover(publication);
  await openProtectedCopy({
    user: offline,
    seed: offlineSeed,
    publication,
    sender: alice,
  });
  assert.deepEqual(await offline.client.operate(inbox), {
    ids: [],
    next: null,
  });

  const opening = await exerciseMixedDelivery(input);
  await assert.rejects(
    opening.senderSession.retireForDirectoryChange({
      sender: alice.event,
      recipient: bob.event,
    }),
    /directories are unchanged/u,
  );
  await exerciseLiveReply(input, opening);
  await exerciseLiveFollowUp(input, opening);
  const { publication: pending } = await prepareProtectedSend(input);
  assert.deepEqual(
    await alice.client.operate({
      operation: 'publish-protected',
      publication: pending,
    }),
    {
      hash: await protectedDeliveryHash(pending.manifest),
    },
  );
  const staleInput = { session: opening.senderSession, text: protectedText };
  const { publication: stale } = await prepareProtectedSend(input, staleInput);
  // Leave an unused KeyPackage from the directory that is about to change.
  await bindReadyDevice(bob);
  await setBlocked(alice, bob, true);
  await assert.rejects(alice.client.operate(publishRequest(stale)), {
    status: 404,
  });
  await setBlocked(alice, bob, false);
  await requestConsent(alice, bob);
  await acceptConsent(alice, bob);
  const remaining = await revokeArchiveDevice(bob, offline.session.deviceId);
  await assert.rejects(
    offline.client.operate(
      protectedRequest(offline, pending.manifest.scope.id),
    ),
    { status: 401 },
  );
  await assert.rejects(
    alice.client.operate({
      operation: 'publish-protected',
      publication: stale,
    }),
    { status: 409 },
  );
  await assert.rejects(
    prepareProtectedSend({ ...input, bob: remaining }, staleInput),
    /requires a new opening/u,
  );
  const { publication: next } = await prepareProtectedSend({
    ...input,
    bob: remaining,
  });
  assert.equal(next.manifest.version, 1);
  assert.equal(stale.manifest.version, 3);
  assert.ok(stale.live);
  const staleWithCurrentGrants = await signedManifest(
    alice,
    { ...next, live: stale.live },
    {
      ...next.manifest,
      version: 3,
      opening: stale.manifest.opening,
      packetHash: stale.manifest.packetHash,
    },
  );
  await assert.rejects(
    alice.client.operate(publishRequest(staleWithCurrentGrants)),
    { status: 409, message: /requires a new opening/u },
  );
  assert.ok(
    next.manifest.grants.every(
      ({ deviceId }) => deviceId !== offline.session.deviceId,
    ),
  );
  assert.deepEqual(
    await alice.client.operate({
      operation: 'publish-protected',
      publication: next,
    }),
    {
      hash: await protectedDeliveryHash(next.manifest),
    },
  );
  await exerciseRenewedOpening(
    { ...input, bob: remaining },
    opening,
    input.recipientSeed,
  );
}

async function assertProtectedThread({
  reader,
  peer,
  publication,
}: {
  reader: AuthorizedActor;
  peer: AuthorizedActor;
  publication: ProtectedPublication;
}): Promise<void> {
  const page = object(
    await reader.client.operate({
      operation: 'protected-thread',
      directory: reader.directory,
      peer: peer.session.accountId,
      before: null,
    }),
  );
  assert.equal(page['next'], null);
  assert.ok(Array.isArray(page['items']) && page['items'].length === 1);
  const { id, senderAccount } = publication.manifest.scope;
  // A kept own row comes back without its copy, while an incoming row this
  // device has not acknowledged comes back whole; a row the page does not
  // hold is simply not named.
  const kept = await threadRows(reader, peer, [id, crypto.randomUUID()]);
  if (senderAccount === reader.session.accountId) {
    const { sequence } = object(page['items'][0]);
    assert.deepEqual(kept, [
      { id, sequence, known: true, recipient_received: false },
    ]);
  } else assert.deepEqual(kept, page['items']);
  // The early check names the kept rows the account still shows: the own row,
  // but not an incoming row before its acknowledgement, nor an unknown id.
  assert.deepEqual(
    await presentRows(reader, [id, crypto.randomUUID()]),
    senderAccount === reader.session.accountId ? [id] : [],
  );
  await assert.rejects(
    reader.client.operate({
      operation: 'protected-kept',
      directory: reader.directory,
      rows: [],
    }),
    { status: 400 },
  );
  await assert.rejects(
    reader.client.operate({
      operation: 'protected-thread',
      directory: reader.directory,
      peer: peer.session.accountId,
      before: '1',
      known: [id],
    }),
    { status: 400 },
  );
  const entry = object(page['items'][0]);
  assert.deepEqual(entry['manifest'], publication.manifest);
  assert.deepEqual(entry['archive'], publication.archive);
  assert.equal(entry['signature'], publication.signature);
  assert.equal(typeof entry['envelope'], 'string');
  assert.equal(entry['received'], false);
}

/** Which of these kept rows the account still shows. */
async function presentRows(
  reader: AuthorizedActor,
  rows: readonly string[],
): Promise<unknown> {
  const { present } = object(
    await reader.client.operate({
      operation: 'protected-kept',
      directory: reader.directory,
      rows,
    }),
  );
  return present;
}

/** The latest page, with the rows a device already kept named as known. */
async function threadRows(
  reader: AuthorizedActor,
  peer: AuthorizedActor,
  known: readonly string[],
): Promise<unknown[]> {
  const { items } = object(
    await reader.client.operate({
      operation: 'protected-thread',
      directory: reader.directory,
      peer: peer.session.accountId,
      before: null,
      known,
    }),
  );
  assert.ok(Array.isArray(items));
  return items as unknown[];
}

async function exerciseProtectedDelivery(
  origin: string,
  store: PilotStore,
): Promise<void> {
  const bobWallet = Wallet.createRandom();
  const alice = await authorizeDirectory(
    await actor(origin, Wallet.createRandom()),
  );
  // One installation signed in to both accounts keeps one device ID.
  const bob = await authorizeDirectory(
    await actor(origin, bobWallet, alice.session.deviceId),
  );
  const fresh = await actor(origin, bobWallet);
  const senderSeed = crypto.getRandomValues(new Uint8Array(48));
  const recipientSeed = crypto.getRandomValues(new Uint8Array(48));
  const offlineSeed = crypto.getRandomValues(new Uint8Array(48));
  const senderCredential = crypto.getRandomValues(new Uint8Array(32));
  const credential = crypto.getRandomValues(new Uint8Array(32));
  let offline: AuthorizedActor | undefined;
  try {
    const senderCapsule = await saveFirstCode(alice, senderCredential);
    const capsule = await saveFirstCode(bob, credential);
    await bindArchiveUser(alice, senderSeed);
    const firstAccess = await bindArchiveUser(bob, recipientSeed);
    offline = await linkDirectory(origin, bob);
    const currentBob = {
      ...bob,
      event: offline.event,
      directory: offline.directory,
    };
    await assert.rejects(
      offline.client.operate({
        operation: 'bind-archive',
        access: await archiveBinding(offline, recipientSeed),
      }),
      { status: 409 },
    );
    await assert.rejects(
      offline.client.operate({
        operation: 'bind-archive',
        access: firstAccess,
      }),
      { status: 403 },
    );
    await bindArchiveUser(offline, offlineSeed);
    await changeContact(currentBob, 'configure', {
      mode: 'wallet',
      inviteHash: null,
    });
    await requestConsent(alice, currentBob);
    await acceptConsent(alice, currentBob);
    await protectedPublicationScenarios({
      alice,
      bob: currentBob,
      offline,
      offlineSeed,
      recipientSeed,
      fresh,
      archiveKeys: {
        sender: senderCapsule.reference.archiveKey,
        recipient: capsule.reference.archiveKey,
      },
      recover: ({ manifest, archive }) =>
        exerciseRecovery({
          store,
          candidate: fresh,
          alice,
          capsule,
          credential,
          packet: { scope: manifest.scope, archive },
          historyOperation: 'protected-history',
          expectedText: protectedText,
        }),
    });
  } finally {
    for (const secret of [
      senderSeed,
      recipientSeed,
      offlineSeed,
      senderCredential,
      credential,
    ])
      secret.fill(0);
    offline?.device.free();
    alice.device.free();
    bob.device.free();
    fresh.device.free();
  }
}

async function preparedRecoveryCode(input: {
  owner: AuthorizedActor;
  material: RecoveryMaterial;
  credential: Uint8Array<ArrayBuffer>;
  previous: string | null;
}) {
  const { owner, material, credential, previous } = input;
  return withRecoveryIdentity(runtime, material, async (identity) => {
    const capsule = await sealRecoveryCapsule({
      accountId: owner.session.accountId,
      credential,
      material,
      identity,
      reader: runtime,
    });
    const body = {
      directory: owner.directory,
      previous,
      capsule: encodedCapsule(capsule),
    };
    const statement = recoveryCodeStatement(body);
    const update = {
      body,
      directoryProof: await sign(owner.identity.signing, statement),
      identityProof: encode(identity.sign(new TextEncoder().encode(statement))),
    };
    return { capsule, request: { operation: 'save-recovery-code', update } };
  });
}

async function recoveredWithReplacement(input: {
  owner: AuthorizedActor;
  recipient: Actor;
  initial: RecoveryCapsule;
  replacement: RecoveryCapsule;
  oldCredential: Uint8Array<ArrayBuffer>;
  newCredential: Uint8Array<ArrayBuffer>;
}): Promise<void> {
  const {
    owner,
    recipient,
    initial,
    replacement,
    oldCredential,
    newCredential,
  } = input;
  const writerId = crypto.randomUUID();
  const writerAccount = crypto.randomUUID();
  const writer = new runtime.DirectDevice(
    memberIdentity({ accountId: writerAccount, deviceId: writerId }),
  );
  const sender = {
    accountId: writerAccount,
    deviceId: writerId,
    signingKey: writer.signing_key(),
  };
  const scope = directScope(crypto.randomUUID(), sender, owner.participant);
  const archive = await archiveDirectText({
    runtime,
    sender: writer,
    scope,
    text,
    recipientKey: base64(initial.reference.archiveKey, 2048),
  }).finally(() => writer.free());
  const opened = object(
    await recipient.client.operate({ operation: 'start-recovery' }),
  );
  assert.deepEqual(opened['capsule'], encodedCapsule(replacement));
  let enrollments = 0;
  const inputForRecovery = {
    runtime,
    authority: {
      current: () =>
        Promise.resolve({
          reference: replacement.reference,
          challenge: uuid(opened['challenge']),
        }),
      async enroll(body, proof) {
        await recipient.client.operate({
          operation: 'enroll',
          body,
          identityProof: encode(proof.identity),
          deviceProof: encode(proof.device),
        });
        enrollments++;
      },
    } satisfies RecoveryAuthority,
    candidate: recipient.participant,
    candidateDevice: recipient.device,
    capsule: replacement,
    archive,
    scope,
    senderKey: sender.signingKey,
  };
  await assert.rejects(
    recoverDirectHistory({ ...inputForRecovery, credential: oldCredential }),
  );
  assert.equal(enrollments, 0);
  assert.equal(
    await recoverDirectHistory({
      ...inputForRecovery,
      credential: newCredential,
    }),
    text,
  );
  assert.equal(enrollments, 1);
}

async function exerciseRecoveryCodeChanges(origin: string): Promise<void> {
  const wallet = Wallet.createRandom();
  const owner = await authorizeDirectory(await actor(origin, wallet));
  const material = createRecoveryMaterial(runtime);
  const oldCredential = crypto.getRandomValues(new Uint8Array(32));
  const newCredential = crypto.getRandomValues(new Uint8Array(32));
  let candidate: Actor | undefined;
  try {
    const status = {
      operation: 'recovery-code-status',
      directory: owner.directory,
    };
    assert.deepEqual(await owner.client.operate(status), { current: null });
    const initial = await preparedRecoveryCode({
      owner,
      material,
      credential: oldCredential,
      previous: null,
    });
    assert.deepEqual(await owner.client.operate(initial.request), {
      id: initial.capsule.reference.id,
    });
    candidate = await actor(origin, wallet);
    const oldAttempt = object(
      await candidate.client.operate({ operation: 'start-recovery' }),
    );
    const replacement = await preparedRecoveryCode({
      owner,
      material,
      credential: newCredential,
      previous: initial.capsule.reference.id,
    });
    assert.deepEqual(await owner.client.operate(status), {
      current: initial.capsule.reference,
    });
    await assert.rejects(candidate.client.operate(replacement.request), {
      status: 409,
      message: 'Device authorization changed. Check again.',
    });
    const expected = { id: replacement.capsule.reference.id };
    assert.deepEqual(
      await Promise.all([
        owner.client.operate(replacement.request),
        owner.client.operate(replacement.request),
      ]),
      [expected, expected],
    );
    await assert.rejects(owner.client.operate(initial.request), {
      status: 409,
    });
    await rejectSupersededAttempt({
      candidate,
      material,
      initial: initial.capsule,
      challenge: uuid(oldAttempt['challenge']),
    });
    await recoveredWithReplacement({
      owner,
      recipient: candidate,
      initial: initial.capsule,
      replacement: replacement.capsule,
      oldCredential,
      newCredential,
    });
  } finally {
    eraseRecoveryMaterial(material);
    oldCredential.fill(0);
    newCredential.fill(0);
    candidate?.device.free();
    owner.device.free();
  }
}

/** An account whose first installation never saved a code: the installation
 * that saves it is ready, and the next one still has to enter it. */
async function exerciseFirstCodeOnReplacement(origin: string): Promise<void> {
  const wallet = Wallet.createRandom();
  const first = await authorizeDirectory(await actor(origin, wallet));
  const material = createRecoveryMaterial(runtime);
  const credential = crypto.getRandomValues(new Uint8Array(32));
  const opened: Actor[] = [first];
  try {
    const second = await recoverDirectory(origin, wallet, first);
    opened.push(second);
    await assertCodeRequired(second);
    const { request } = await preparedRecoveryCode({
      owner: second,
      material,
      credential,
      previous: null,
    });
    await second.client.operate(request);
    assert.deepEqual(await bindArchiveAccess(second, material.seed), {
      status: 'bound',
    });
    const third = await recoverDirectory(origin, wallet, second);
    opened.push(third);
    await assertCodeRequired(third);
  } finally {
    eraseRecoveryMaterial(material);
    credential.fill(0);
    for (const { device } of opened) device.free();
  }
}

async function rejectSupersededAttempt(input: {
  candidate: Actor;
  material: RecoveryMaterial;
  initial: RecoveryCapsule;
  challenge: string;
}) {
  const { candidate, material, initial, challenge } = input;
  const body = {
    accountId: candidate.session.accountId,
    deviceId: candidate.session.deviceId,
    deviceKey: encode(candidate.participant.signingKey),
    capsuleId: initial.reference.id,
    challenge,
  };
  const statement = recoveryStatement(body);
  await withRecoveryIdentity(runtime, material, async (identity) => {
    await assert.rejects(
      candidate.client.operate({
        operation: 'enroll',
        body,
        identityProof: encode(identity.sign(statement)),
        deviceProof: encode(candidate.device.sign_statement(statement)),
      }),
      { status: 409 },
    );
  });
}

async function exerciseProtectedMediaTransport(input: {
  origin: string;
  uploads: AttachmentService;
}): Promise<void> {
  const { origin, uploads } = input;
  const authorized = async () =>
    authorizeDirectory(await actor(origin, Wallet.createRandom()));
  const [alice, bob, other] = await Promise.all([
    authorized(),
    authorized(),
    authorized(),
  ]);
  const senderSeed = crypto.getRandomValues(new Uint8Array(48));
  const recipientSeed = crypto.getRandomValues(new Uint8Array(48));
  const credential = crypto.getRandomValues(new Uint8Array(32));
  const recipientCredential = crypto.getRandomValues(new Uint8Array(32));
  try {
    const senderCapsule = await saveFirstCode(alice, credential);
    const recipientCapsule = await saveFirstCode(bob, recipientCredential);
    await bindArchiveUser(alice, senderSeed);
    await bindArchiveUser(bob, recipientSeed);
    await changeContact(bob, 'configure', { mode: 'wallet', inviteHash: null });
    await requestConsent(alice, bob);
    await acceptConsent(alice, bob);
    await publishAndReadMedia({
      pair: {
        alice,
        bob,
        archiveKeys: {
          sender: senderCapsule.reference.archiveKey,
          recipient: recipientCapsule.reference.archiveKey,
        },
      },
      other,
      uploads,
      recipientSeed,
    });
  } finally {
    senderSeed.fill(0);
    recipientSeed.fill(0);
    credential.fill(0);
    recipientCredential.fill(0);
    for (const { device } of [alice, bob, other]) device.free();
  }
}

async function publishAndReadMedia({
  pair,
  other,
  uploads,
  recipientSeed,
}: {
  pair: ProtectedPair;
  other: AuthorizedActor;
  uploads: AttachmentService;
  recipientSeed: Uint8Array<ArrayBuffer>;
}) {
  const bytes = Uint8Array.of(15, 74, 229, 3, 51);
  const hash = await bytesHash(bytes);
  const ref = {
    id: crypto.randomUUID(),
    hash,
    bytes: bytes.length,
    parts: [{ hash, bytes: bytes.length }],
  };
  const content = attachmentContent({
    version: 1,
    name: 'synthetic-fixture.bin',
    type: 'application/octet-stream',
    caption: 'Synthetic attachment',
    image: false,
    file: {
      ref,
      encryption: JSON.stringify({ fixture: 'opaque file payload' }),
    },
    thumbnail: null,
  });
  const message = crypto.randomUUID();
  const { alice, bob } = pair;
  const { publication } = await prepareProtectedSend(pair, undefined, {
    id: message,
    content,
  });
  assert.ok(publication.media);
  const send = (body: ProtectedPublication) =>
    alice.client.operate(publishRequest(body));
  await assert.rejects(send(publication), { status: 409 });
  await assert.rejects(
    send({
      ...publication,
      media: { ...publication.media, ciphertext: encode(Uint8Array.of(1)) },
    }),
    { status: 400 },
  );
  await uploads.operate(alice, 'attachment-reserve', {
    message,
    peer: bob.session.accountId,
    refs: [ref],
  });
  await uploads.operate(alice, 'attachment-part', {
    id: ref.id,
    index: 0,
    ciphertext: encode(bytes),
  });
  await uploads.operate(alice, 'attachment-finish', { id: ref.id });
  const accepted = await send(publication);
  assert.deepEqual(await send(publication), accepted);
  await assert.rejects(
    uploads.operate(alice, 'attachment-cancel', { message }),
    { status: 409 },
  );

  const delivery = protectedDelivery(
    await bob.client.operate(protectedRequest(bob, message)),
  );
  const scope = publication.manifest.scope;
  const opened = await readProtectedDelivery({
    runtime,
    device: bob.session,
    seed: recipientSeed,
    senderKey: alice.participant.signingKey,
    scope,
    delivery,
  });
  assert.deepEqual(
    await openProtectedMedia({
      scope,
      ticket: opened.text,
      block: delivery.media,
    }),
    content,
  );
  const part = (reader: AuthorizedActor, id = ref.id) =>
    reader.client.operate({
      operation: 'protected-media-part',
      directory: reader.directory,
      message,
      id,
      index: 0,
    });
  assert.deepEqual(await part(bob), { ciphertext: encode(bytes) });
  await assert.rejects(part(other), { status: 404 });
  await assert.rejects(part(bob, crypto.randomUUID()), { status: 404 });
  const confirm = (reader: AuthorizedActor) =>
    reader.client.operate({
      operation: 'protected-media-confirm',
      directory: reader.directory,
      message,
      id: ref.id,
    });
  assert.deepEqual(await confirm(bob), { status: 'readable' });
  await assert.rejects(confirm(other), { status: 404 });
  await setBlocked(alice, bob, true);
  await assert.rejects(part(bob), { status: 423 });
  await assert.rejects(confirm(bob), { status: 423 });
  await verifyProtectedMediaRemoval({
    pair,
    message,
    hash: await protectedDeliveryHash(publication.manifest),
  });
  assert.deepEqual(await send(publication), accepted);
  await assert.rejects(part(bob), { status: 404 });
  await assert.rejects(confirm(bob), { status: 404 });
}

async function verifyProtectedMediaRemoval({
  pair: { alice, bob },
  message,
  hash,
}: {
  pair: ProtectedPair;
  message: string;
  hash: string;
}) {
  const remove = async (owner: AuthorizedActor, contentHash = hash) => {
    const { session, directory, identity, event } = owner;
    const operation = 'delete-protected';
    const proof = {
      deviceId: session.deviceId,
      directory,
      payload: { id: message, hash: contentHash, revision: event.revision },
    };
    const signature = await sign(
      identity.signing,
      messageBody(session.accountId, session.deviceId, operation, proof),
    );
    return owner.client.operate({ operation, proof: { ...proof, signature } });
  };
  await assert.rejects(remove(bob), { status: 404 });
  await assert.rejects(remove(alice, await digest('different attachment')), {
    status: 409,
  });
  // A kept own row comes back without its copy, and once removed it is no
  // longer named, so the device drops that row alone.
  const [kept] = await threadRows(alice, bob, [message]);
  assert.deepEqual(Object.keys(object(kept)).sort(), [
    'id',
    'known',
    'recipient_received',
    'sequence',
  ]);
  assert.equal(object(kept)['id'], message);
  assert.deepEqual(await presentRows(alice, [message]), [message]);
  assert.deepEqual(await remove(alice), { status: 'saved' });
  assert.equal(
    (await threadRows(alice, bob, [message])).some(
      (row) => object(row)['id'] === message,
    ),
    false,
  );
  assert.deepEqual(await presentRows(alice, [message]), []);
  assert.deepEqual(await remove(alice), { status: 'saved' });
  await assert.rejects(
    alice.client.operate({ operation: 'protected-history', id: message }),
    { status: 404 },
  );
  await assert.rejects(bob.client.operate(protectedRequest(bob, message)), {
    status: 404,
  });
}

async function runHttpRegression(): Promise<void> {
  const pool = new pg.Pool({
    connectionString: connection.href,
    max: 3,
    connectionTimeoutMillis: 3000,
    statement_timeout: 4000,
  });
  const database = new Database(connection.href);
  const objectRoot = await realpath(
    await mkdtemp(join(tmpdir(), '0xdmme-openmls-http-')),
  );
  const objects = new ObjectStore(objectRoot);
  try {
    await database.migrate();
    await objects.initialize();
    const uploads = new AttachmentService(
      database.attachments,
      database.messages,
      objects,
      chatFileLimit,
    );
    const store = new LabRoster(pool);
    const product = createProtectedMessaging({
      accounts: everyAccount,
      pool,
      contacts: database.contacts,
      devices: database.devices,
      verify: runtime.verify_identity_signature,
      groups: database.groups,
      groupMessages: database.groupMessages,
      viewOnce: database.viewOnce,
      daily: database.daily,
      status: database.statuses,
      messages: database.messages,
      backups: database.backups,
      social: {
        dms: database.socialDm,
        crypto: database.socialCrypto,
        history: database.socialHistory,
        media: database.socialMedia,
      },
      media: { store: database.attachments, objects },
    });
    const operate = await openLabDelivery({
      pool,
      contacts: database.contacts,
      devices: database.devices,
      roster: store,
      verify: runtime.verify_identity_signature,
      operate: product,
    });
    const services = { database, operate };
    // The separate recovery fixture represents a later sign-in window.
    await withPilotHttp(services, (origin) =>
      exercise(origin, store, (input) =>
        withPilotHttp(services, (recoveryOrigin) =>
          recoverConversationArchive({ ...input, origin: recoveryOrigin }),
        ),
      ),
    );
    await withPilotHttp(services, (origin) =>
      exerciseProtectedDelivery(origin, store),
    );
    await withPilotHttp(services, exerciseRecoveryCodeChanges);
    await withPilotHttp(services, exerciseFirstCodeOnReplacement);
    const { rows } = await pool.query<{ count: number }>(
      'SELECT count(*)::integer AS count FROM openmls_lab.deliveries',
    );
    assert.equal(rows[0]?.count, 2);
    const { rows: counters } = await pool.query<{
      messages: number;
      grants: number;
      key_packages: number;
      used_packages: number;
    }>(
      `SELECT (SELECT count(*)::integer FROM hash_talk.protected_deliveries) AS messages,
              (SELECT count(*)::integer FROM hash_talk.protected_grants) AS grants,
              (SELECT count(*)::integer FROM hash_talk.protected_device_bindings) AS key_packages,
              (SELECT count(*)::integer FROM hash_talk.protected_used_key_packages) AS used_packages`,
    );
    assert.deepEqual(counters[0], {
      messages: 8,
      grants: 21,
      key_packages: 2,
      used_packages: 2,
    });
    const result = {
      walletSignInOverAppHttp: true,
      walletFreeQrLinkedDevicePublishedOpenMls: true,
      postgresDeliveries: rows[0]?.count,
      authorizedRecipientOpenedFirstText: true,
      freshDeviceRecoveredExactArchive: true,
      persistedRecoveryProofAuthorizedDevice: true,
      refusedUnconsentedOrForgedSend: true,
      realPendingConsentAndBlocksSuspendedDelivery: true,
      acceptedReceiptSurvivedBlock: true,
      staleAndRevokedRecipientDevicesRefused: true,
      refusedCrossAccountReadAndUnprovenRecovery: true,
      refusedRecoveryReplay: true,
      bothAccountsRecoveredSameConversationArchive: true,
      linkedDeviceBoundKeyToCurrentSignedDirectory: true,
      protectedDeliveryWithoutAnyKeyPackages: true,
      mixedPublicationDeliveredToReadyAndOfflineDevices: true,
      signedUnknownFormatRefused: true,
      sameMlsGroupDeliveredFollowUpsInBothDirections: true,
      offlineDeviceOpenedProtectedFollowUp: true,
      exactFollowUpRetriesAndPacketReplayChecked: true,
      staleOpeningRefusedWithCurrentGrants: true,
      retiredGroupReplacedWithSameDeviceSigningKeys: true,
      staleKeyPackageExcludedAfterDirectoryChange: true,
      acceptedHistoryReadableAfterGroupRetirement: true,
      liveKeyPackageConsumedOnlyOnAcceptedPublication: true,
      protectedHistoryRecoveredBeforeDeviceReceipt: true,
      revokedDeviceDeniedPendingCopyAndExcludedFromNewGrants: true,
      replacedRecoveryCodePreservedIdentityAndHistory: true,
    };
    await writeFile(
      new URL('http-result.json', scratch),
      `${JSON.stringify(result, null, 2)}\n`,
    );
    process.stdout.write(
      'Authenticated OpenMLS HTTP send and fresh-device recovery passed.\n',
    );
    await withPilotHttp(services, (origin) =>
      exerciseProtectedMediaTransport({ origin, uploads }),
    );
    process.stdout.write(
      'Protected media admission, download authorization, retries and bilateral removal passed over HTTP.\n',
    );
    await withPilotHttp(services, (origin) =>
      exerciseGroupMaterial({
        origin,
        groups: database.groups,
        retention: database.groupRetention,
        pool,
      }),
    );
    await withPilotHttp(services, (origin) =>
      exerciseUnreadyGroupDevice({ origin, groups: database.groups, pool }),
    );
    await withPilotHttp(services, (origin) =>
      exerciseUnreadyStatusAudience(origin, database.statuses),
    );
    await withPilotHttp(services, (origin) =>
      exerciseAccountWithoutCode(origin, database),
    );
    await withPilotHttp(services, exercisePendingDirectDevice);
    await withPilotHttp(services, (origin) =>
      exerciseSignedGroupMembership(origin, database.groups),
    );
    process.stdout.write(
      'Protected group material verified current membership and device directories over HTTP.\n',
    );
    if (process.env['OPENMLS_PRODUCT_BROWSER'] === '1')
      await withPilotHttp(services, (origin) =>
        applicationBrowser(origin, pool, uploads, {
          database,
          media: new GroupMediaService(
            database.groupMedia,
            database.groupRetention,
            objects,
          ),
          social: new SocialDmService(database, objects),
          status: new StatusService(
            database.statuses,
            database.statusMedia,
            objects,
          ),
        }),
      );
  } finally {
    await Promise.all([
      pool.end(),
      database.close(),
      rm(objectRoot, { recursive: true, force: true }),
    ]);
  }
}

export {
  acceptConsent,
  actor,
  authorizeDirectory,
  bindArchiveUser,
  changeContact,
  connection,
  linkDirectory,
  prepareProtectedSend,
  provision,
  readDelivery,
  requestConsent,
  revokeArchiveDevice,
  signedPublication,
};

if (import.meta.main) await runHttpRegression();
