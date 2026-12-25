import { completeLargeGroupUpload } from '../fixtures/group-media-boundary.ts';
import { fixtureGroupPhoto } from '../fixtures/group-photo.ts';
import {
  groupMediaQuota,
  groupMediaWarning,
  groupMediaTarget,
} from '../../src/shared/group-quota/index.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import pg from 'pg';
import { mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ObjectStore } from '../../src/server/object-store/index.ts';
import {
  sealFile,
  openFile,
} from '../../src/client/attachment-crypto/index.ts';
import {
  attachmentRef,
  chatFileLimit,
  partLimit,
} from '../../src/shared/attachments/index.ts';
import { Wallet } from 'ethers';
import { Database } from '../../src/server/database/index.ts';
import { AccountService } from '../../src/server/account/index.ts';
import { DeviceService } from '../../src/server/devices/index.ts';
import { ContactService } from '../../src/server/contacts/index.ts';
import { MessageService } from '../../src/server/messages/index.ts';
import { NotificationService } from '../../src/server/notifications/index.ts';
import { verifyGroupDeletion } from '../../src/shared/group-messages/index.ts';
import { messageBody } from '../../src/shared/messages/index.ts';
import { MessageCrypto } from '../../src/client/message-crypto/index.ts';
import {
  createRecoveryKey,
  openRecoveryKey,
  openRoomKey,
} from '../../src/client/message-recovery/index.ts';
import { readWebConfiguration } from '../../src/server/web-configuration/index.ts';
import { groupParticipant } from '../fixtures/group-participant.ts';
import { contactBody } from '../../src/shared/contacts/index.ts';
import {
  AccountError,
  object,
  base64,
  encode,
} from '../../src/shared/account/index.ts';
import {
  groupConsentProof,
  groupEventProof,
  groupEventHash,
} from '../../src/shared/groups/index.ts';
import type {
  GroupEvent,
  GroupConsent,
} from '../../src/shared/groups/index.ts';
import { groupLinkProof } from '../../src/shared/groups/links.ts';
import type { GroupLink } from '../../src/shared/groups/links.ts';
import { GroupAdmission } from '../../src/server/database/group-admission.ts';
import { groupTextUsage } from '../../src/server/database/group-quota.ts';
import { sign, digest, canonical } from '../../src/shared/devices/index.ts';

await test('persistent governance: atomic creation, invitations, transfer, removal and frequency survive deletion', async (t) => {
  const config = readWebConfiguration(process.env);
  if (!new URL(config.databaseUrl).pathname.startsWith('/hash_talk_test'))
    throw new Error('Banco exclusivo de teste necessário.');
  const db = new Database(config.databaseUrl),
    inspector = new pg.Client({ connectionString: config.databaseUrl });
  await db.migrate();
  await inspector.connect();
  const accounts = new AccountService({
      store: db.authentication,
      origin: 'http://127.0.0.1:45119',
    }),
    devices = new DeviceService(db.devices),
    contacts = new ContactService(db.contacts, db.devices);
  const ids: string[] = [],
    groupIds: string[] = [],
    machines: MessageCrypto[] = [];
  const mediaDirectory = await realpath(
    await mkdtemp(join(tmpdir(), '0xdmme-group-media-')),
  );
  const objects = new ObjectStore(mediaDirectory);
  await objects.initialize();
  const notifications = new NotificationService({
    store: db.daily,
    devices: db.devices,
    config: null,
  });
  const messages = new MessageService(db, db.devices, objects, {
    notifications,
  });
  const publicMessages = new MessageService(db, db.devices);
  t.after(async () => {
    for (const machine of machines) machine.close();
    await messages.close();
    await publicMessages.close();
    await notifications.close();
    await rm(mediaDirectory, { recursive: true, force: true });
    await inspector.query('BEGIN');
    for (const table of [
      'group_reads',
      'group_controls',
      'group_media',
      'group_cleanups',
      'group_packets',
      'group_key_sets',
      'group_matrix_envelopes',
      'group_consents',
      'group_members',
      'group_events',
      'group_creation_window',
    ])
      await inspector.query(
        `DELETE FROM hash_talk.${table} WHERE group_id=ANY($1::uuid[])`,
        [groupIds],
      );
    await inspector.query(
      'DELETE FROM hash_talk.groups WHERE id=ANY($1::uuid[])',
      [groupIds],
    );
    await inspector.query(
      'DELETE FROM hash_talk.contact_relations WHERE lo=ANY($1::uuid[]) OR hi=ANY($1::uuid[])',
      [ids],
    );
    for (const table of [
      'contact_controls',
      'contact_blocks',
      'message_recovery_keys',
      'matrix_devices',
      'device_events',
      'device_directories',
      'login_sessions',
      'login_devices',
    ])
      await inspector.query(
        `DELETE FROM hash_talk.${table} WHERE account_id=ANY($1::uuid[])`,
        [ids],
      );
    await inspector.query(
      'DELETE FROM hash_talk.accounts WHERE id=ANY($1::uuid[])',
      [ids],
    );
    await inspector.query('COMMIT');
    await inspector.end();
    await db.close();
  });
  async function user() {
    const wallet = Wallet.createRandom(),
      challenge = await accounts.challenge({
        ecosystem: 'evm',
        address: wallet.address,
        chainId: 1,
        deviceId: crypto.randomUUID(),
      });
    const login = await accounts.login(
      {
        id: challenge.id,
        signature: await wallet.signMessage(challenge.message),
      },
      challenge.browserToken,
    );
    ids.push(login.session.accountId);
    const participant = await groupParticipant({
      accountId: login.session.accountId,
      deviceId: login.session.deviceId,
    });
    await devices.commit(login.session, {
      event: participant.directory,
      profile: null,
    });
    return { ...participant, session: login.session, wallet };
  }
  type User = Awaited<ReturnType<typeof user>>;
  async function message(
    service: MessageService,
    u: User,
    op: string,
    payload: Record<string, unknown> = {},
  ) {
    const proof = { deviceId: u.deviceId, directory: u.head, payload };
    return service.operate(op, u.session, {
      ...proof,
      signature: await sign(
        u.signing,
        messageBody(u.accountId, u.deviceId, op, proof),
      ),
    });
  }
  const authority = (u: User) => ({ session: u.session, directory: u.head });
  const fields = (u: User) => ({
    actor: u.accountId,
    deviceId: u.deviceId,
    directory: u.head,
    authorityRevision: 1,
  });
  async function contact(
    u: User,
    op: string,
    payload: Record<string, unknown> = {},
  ) {
    const proof = { directory: u.head, payload };
    return contacts.operate(op, u.session, {
      ...proof,
      signature: await sign(
        u.signing,
        contactBody(u.accountId, u.deviceId, op, proof),
      ),
    });
  }
  async function changeContact(
    u: User,
    op: string,
    payload: Record<string, unknown>,
  ) {
    const state = object(await contact(u, 'state'));
    return contact(u, op, { revision: state['revision'], ...payload });
  }
  async function event(
    u: User,
    previous: GroupEvent | null,
    values: Partial<GroupEvent> = {},
  ) {
    const groupId = previous?.groupId ?? crypto.randomUUID();
    if (!groupIds.includes(groupId)) groupIds.push(groupId);
    const e: GroupEvent = {
      version: 1,
      groupId,
      revision: 1,
      epoch: 1,
      previous: null,
      kind: 'create',
      ...fields(u),
      target: null,
      owner: u.accountId,
      members: [{ accountId: u.accountId, role: 'owner', joined: 1 }],
      consent: null,
      signature: '',
      ...(previous
        ? {
            ...previous,
            ...fields(u),
            revision: previous.revision + 1,
            epoch: previous.epoch + 1,
            previous: await groupEventHash(previous),
            consent: null,
          }
        : {}),
      ...values,
    };
    e.members.sort((a, b) => a.accountId.localeCompare(b.accountId));
    e.signature = await sign(u.signing, groupEventProof(e));
    return e;
  }
  async function proposal(
    u: User,
    state: GroupEvent,
    target: User,
    kind: GroupConsent['kind'],
  ) {
    const p: GroupConsent = {
      version: 1,
      id: crypto.randomUUID(),
      kind,
      groupId: state.groupId,
      head: await groupEventHash(state),
      ...fields(u),
      target: target.accountId,
      targetDirectory: target.head,
      targetRevision: target.directory.revision,
      signature: '',
    };
    p.signature = await sign(u.signing, groupConsentProof(p));
    await db.groups.propose(authority(u), p);
    return p;
  }
  const owner = await user(),
    member = await user(),
    outsider = await user();
  await changeContact(member, 'configure', {
    mode: 'wallet',
    inviteHash: null,
  });
  await changeContact(owner, 'request', {
    target: member.accountId,
    invite: null,
  });
  await changeContact(member, 'respond', {
    target: owner.accountId,
    accept: true,
  });
  await t.test(
    'direct addition and revocable link preserve authorization, periods, blocking and quotas',
    async () => {
      const admin = await user(),
        contactUser = await user(),
        visitor = await user();
      const first = await event(admin, null);
      await message(messages, admin, 'group-commit', { event: first });
      const direct = await event(admin, first, {
        kind: 'add',
        target: contactUser.accountId,
        members: [
          ...first.members,
          { accountId: contactUser.accountId, role: 'member', joined: 2 },
        ],
      });
      await assert.rejects(
        message(messages, admin, 'group-commit', { event: direct }),
      );
      await changeContact(contactUser, 'configure', {
        mode: 'wallet',
        inviteHash: null,
      });
      await changeContact(admin, 'request', {
        target: contactUser.accountId,
        invite: null,
      });
      await changeContact(contactUser, 'respond', {
        target: admin.accountId,
        accept: true,
      });
      const adds = await Promise.allSettled([
        message(messages, admin, 'group-commit', { event: direct }),
        message(messages, admin, 'group-commit', { event: direct }),
      ]);
      assert.ok(adds.every((r) => r.status === 'fulfilled'));
      assert.equal(
        (await db.groups.incoming(authority(contactUser), null)).items.length,
        0,
      );
      assert.equal(
        (await db.groups.current(authority(contactUser), first.groupId)).members
          .length,
        2,
      );
      assert.equal(
        (
          await db.contacts.withMaintenance((client) =>
            db.groups.allowedPeriods(client, contactUser.accountId, [
              { groupId: first.groupId, epoch: 1 },
            ]),
          )
        ).size,
        0,
      );
      await assert.rejects(
        message(messages, contactUser, 'group-commit', {
          event: await event(contactUser, direct, {
            kind: 'add',
            target: visitor.accountId,
            members: [
              ...direct.members,
              { accountId: visitor.accountId, role: 'member', joined: 3 },
            ],
          }),
        }),
      );
      const promoted = await event(admin, direct, {
        kind: 'role',
        target: contactUser.accountId,
        members: direct.members.map((m) =>
          m.accountId === contactUser.accountId ? { ...m, role: 'admin' } : m,
        ),
      });
      await message(messages, admin, 'group-commit', { event: promoted });
      const token = 'a'.repeat(64),
        link: GroupLink = {
          version: 1,
          id: crypto.randomUUID(),
          groupId: first.groupId,
          head: await groupEventHash(promoted),
          ...fields(contactUser),
          tokenHash: await digest(token),
          signature: '',
        };
      link.signature = await sign(contactUser.signing, groupLinkProof(link));
      const quotaBefore = await groupTextUsage(inspector, first.groupId);
      const noCapacity = new GroupAdmission({
        groups: db.groups,
        contacts: db.contacts,
        devices: db.devices,
        capacity: 1,
      });
      await assert.rejects(
        noCapacity.publish(authority(contactUser), link),
        /Global capacity/u,
      );
      assert.equal(
        await message(messages, admin, 'group-link-current', {
          groupId: first.groupId,
          head: await groupEventHash(promoted),
        }),
        null,
      );
      assert.equal(await groupTextUsage(inspector, first.groupId), quotaBefore);
      await message(messages, contactUser, 'group-link-publish', { link });
      assert.equal(
        await groupTextUsage(inspector, first.groupId),
        quotaBefore + Buffer.byteLength(JSON.stringify(link)) + 512,
      );
      await assert.rejects(
        message(messages, visitor, 'group-link-publish', { link }),
      );
      await assert.rejects(
        message(messages, visitor, 'group-link-revoke', {
          groupId: first.groupId,
          head: await groupEventHash(promoted),
        }),
      );
      await assert.rejects(
        message(messages, visitor, 'group-history', {
          groupId: first.groupId,
          after: 0,
        }),
      );
      await assert.rejects(
        message(messages, visitor, 'group-link-history', {
          groupId: first.groupId,
          after: 0,
          token: 'b'.repeat(64),
        }),
      );
      const metadata = object(
        await message(messages, visitor, 'group-link-history', {
          groupId: first.groupId,
          after: 0,
          token,
        }),
      );
      assert.deepEqual(metadata['link'], link);
      const directories = object(
        await message(messages, visitor, 'group-link-directory', {
          groupId: first.groupId,
          head: await groupEventHash(promoted),
          token,
          accounts: [{ accountId: contactUser.accountId, after: 0 }],
        }),
      );
      assert.deepEqual(directories['recovery'], []);
      await assert.rejects(
        message(messages, visitor, 'group-profile', {
          groupId: first.groupId,
          head: await groupEventHash(promoted),
        }),
      );
      const joined = await event(visitor, promoted, {
        kind: 'link-join',
        target: visitor.accountId,
        link,
        members: [
          ...promoted.members,
          { accountId: visitor.accountId, role: 'member', joined: 4 },
        ],
      });
      await assert.rejects(
        message(messages, visitor, 'group-commit', { event: joined }),
      );
      await assert.rejects(
        message(messages, visitor, 'group-link-join', {
          event: joined,
          token: 'b'.repeat(64),
        }),
      );
      await message(messages, visitor, 'group-link-join', {
        event: joined,
        token,
      });
      await message(messages, visitor, 'group-link-join', {
        event: joined,
        token,
      });
      assert.equal(
        (await db.groups.current(authority(visitor), first.groupId)).members
          .length,
        3,
      );
      assert.equal(
        (
          await db.contacts.withMaintenance((client) =>
            db.groups.allowedPeriods(client, visitor.accountId, [
              { groupId: first.groupId, epoch: 3 },
              { groupId: first.groupId, epoch: 4 },
            ]),
          )
        ).size,
        1,
      );
      const leaving = await event(visitor, joined, {
        kind: 'leave',
        target: visitor.accountId,
        members: joined.members.filter(
          (m) => m.accountId !== visitor.accountId,
        ),
      });
      delete leaving.link;
      leaving.signature = await sign(visitor.signing, groupEventProof(leaving));
      await message(messages, visitor, 'group-commit', { event: leaving });
      await assert.rejects(
        message(messages, visitor, 'group-current', { groupId: first.groupId }),
      );
      const rejoined = await event(visitor, leaving, {
        kind: 'link-join',
        target: visitor.accountId,
        link,
        members: [
          ...leaving.members,
          { accountId: visitor.accountId, role: 'member', joined: 6 },
        ],
      });
      await message(messages, contactUser, 'group-link-revoke', {
        groupId: first.groupId,
        head: await groupEventHash(leaving),
      });
      await assert.rejects(
        message(messages, visitor, 'group-link-join', {
          event: rejoined,
          token,
        }),
      );
      await assert.rejects(
        message(messages, visitor, 'group-link-history', {
          groupId: first.groupId,
          after: 0,
          token,
        }),
      );
      const freshToken = 'c'.repeat(64);
      const fresh = {
        ...link,
        tokenHash: await digest(freshToken),
        id: crypto.randomUUID(),
        head: await groupEventHash(leaving),
        signature: '',
      };
      fresh.signature = await sign(contactUser.signing, groupLinkProof(fresh));
      await message(messages, contactUser, 'group-link-publish', {
        link: fresh,
      });
      const joinedAgain = await event(visitor, leaving, {
        kind: 'link-join',
        target: visitor.accountId,
        link: fresh,
        members: [
          ...leaving.members,
          { accountId: visitor.accountId, role: 'member', joined: 6 },
        ],
      });
      await assert.rejects(
        message(messages, visitor, 'group-link-join', {
          event: joinedAgain,
          token,
        }),
      );
      await message(messages, visitor, 'group-link-join', {
        event: joinedAgain,
        token: freshToken,
      });
      assert.equal(
        (
          await db.contacts.withMaintenance((client) =>
            db.groups.allowedPeriods(client, visitor.accountId, [
              { groupId: first.groupId, epoch: 4 },
              { groupId: first.groupId, epoch: 6 },
            ]),
          )
        ).size,
        1,
      );
      const demoted = await event(admin, joinedAgain, {
        kind: 'role',
        target: contactUser.accountId,
        members: joinedAgain.members.map((m) =>
          m.accountId === contactUser.accountId ? { ...m, role: 'member' } : m,
        ),
      });
      delete demoted.link;
      demoted.signature = await sign(admin.signing, groupEventProof(demoted));
      await message(messages, admin, 'group-commit', { event: demoted });
      assert.equal(
        await message(messages, admin, 'group-link-current', {
          groupId: first.groupId,
          head: await groupEventHash(demoted),
        }),
        null,
      );
      const removed = await event(admin, demoted, {
        kind: 'remove',
        target: contactUser.accountId,
        members: demoted.members.filter(
          (m) => m.accountId !== contactUser.accountId,
        ),
      });
      await message(messages, admin, 'group-commit', { event: removed });
      await changeContact(admin, 'block', {
        wallet: { ecosystem: 'evm', address: contactUser.wallet.address },
        blocked: true,
      });
      await assert.rejects(
        message(messages, admin, 'group-commit', {
          event: await event(admin, removed, {
            kind: 'add',
            target: contactUser.accountId,
            members: [
              ...removed.members,
              {
                accountId: contactUser.accountId,
                role: 'member',
                joined: removed.epoch + 1,
              },
            ],
          }),
        }),
      );
      const formerIssuer = object(
        await message(messages, visitor, 'group-directory', {
          groupId: first.groupId,
          head: await groupEventHash(removed),
          accounts: [{ accountId: contactUser.accountId, after: 0 }],
        }),
      );
      assert.equal((formerIssuer['directories'] as unknown[]).length, 1);
    },
  );
  const first = await event(owner, null);
  assert.deepEqual(await message(messages, owner, 'group-mode'), {
    mode: 'configured',
  });
  assert.deepEqual(await message(publicMessages, owner, 'group-mode'), {
    mode: 'configured',
  });
  await assert.rejects(
    message(messages, owner, 'group-commit', {
      event: first,
      eligibility: { balance: '100000' },
    }),
  );
  const authorizationSignals: boolean[] = [];
  let signalFailed = false;
  const stopChanges = db.changes.subscribe({
    notify: (change) => authorizationSignals.push(change.authorization),
    failed: () => {
      signalFailed = true;
    },
  });
  t.after(stopChanges);
  await message(messages, owner, 'group-commit', { event: first });
  // Creation adds a fresh group; invalidating the author's existing authority
  // would cancel its own confirmed creation before the profile can be saved.
  assert.deepEqual(authorizationSignals, [false]);
  assert.equal(signalFailed, false);
  await message(publicMessages, owner, 'group-commit', { event: first });
  assert.deepEqual(authorizationSignals, [false]);
  await assert.rejects(
    message(messages, outsider, 'group-current', { groupId: first.groupId }),
  );
  await assert.rejects(db.groups.current(authority(outsider), first.groupId));
  const invite = await proposal(owner, first, member, 'invite');
  assert.equal(
    (await db.groups.incoming(authority(member), null)).items.length,
    1,
  );
  await changeContact(owner, 'block', {
    wallet: { ecosystem: 'evm', address: member.wallet.address },
    blocked: true,
  });
  assert.equal(
    (await db.groups.incoming(authority(member), null)).items.length,
    0,
  );
  await assert.rejects(
    db.groups.history(authority(member), { groupId: first.groupId, after: 0 }),
  );
  await changeContact(owner, 'block', {
    wallet: { ecosystem: 'evm', address: member.wallet.address },
    blocked: false,
  });
  await changeContact(owner, 'request', {
    target: member.accountId,
    invite: null,
  });
  await changeContact(member, 'respond', {
    target: owner.accountId,
    accept: true,
  });
  const joined = await event(member, first, {
    kind: 'join',
    target: member.accountId,
    consent: invite,
    members: [
      ...first.members,
      { accountId: member.accountId, role: 'member', joined: 2 },
    ],
  });
  authorizationSignals.length = 0;
  const commits = await Promise.allSettled([
    db.groups.commit(authority(member), { event: joined }),
    db.groups.commit(authority(member), { event: joined }),
  ]);
  assert.ok(commits.every((r) => r.status === 'fulfilled'));
  // Membership changes still invalidate cached authority immediately, once
  // for the committed transition even when the same signed event is retried.
  assert.deepEqual(authorizationSignals, [true]);
  assert.equal(signalFailed, false);
  stopChanges();
  assert.equal((await db.groups.list(authority(member), null)).items.length, 1);
  const participants = [owner, member].sort((a, b) =>
    a.accountId.localeCompare(b.accountId),
  );
  const ownVault = (u: User) => ({ ...u.authority, session: u.session });
  const recovery = await Promise.all(
    participants.map(async (u) => {
      const key = await createRecoveryKey(ownVault(u));
      await message(messages, u, 'recovery-register', { key });
      return key;
    }),
  );
  const machine = async (u: User) => {
    const result = await MessageCrypto.create({
      accountId: u.accountId,
      deviceId: u.deviceId,
      store: null,
      transport: (op, payload) => message(messages, u, op, payload),
    });
    machines.push(result);
    await result.prepare(ownVault(u));
    return result;
  };
  const sender = await machine(owner),
    reader = await machine(member),
    groupHead = await groupEventHash(joined);
  await t.test(
    'group send preparation returns the existing pages under a current membership check',
    async () => {
      const groupId = joined.groupId;
      const after = joined.revision;
      const accounts = joined.members.map((member) => ({
        accountId: member.accountId,
        after: 0,
      }));
      assert.deepEqual(
        await message(messages, owner, 'group-send-preparation', {
          groupId,
          after,
        }),
        {
          history: await message(messages, owner, 'group-history', {
            groupId,
            after,
          }),
          directories: await message(messages, owner, 'group-directory', {
            groupId,
            head: groupHead,
            accounts,
          }),
        },
      );
      assert.deepEqual(
        await message(messages, owner, 'group-send-preparation', {
          groupId,
          after: 0,
        }),
        {
          history: await message(messages, owner, 'group-history', {
            groupId,
            after: 0,
          }),
          directories: null,
        },
      );
      await assert.rejects(
        message(messages, outsider, 'group-send-preparation', {
          groupId,
          after,
        }),
        { status: 403 },
      );
    },
  );
  await changeContact(owner, 'block', {
    wallet: { ecosystem: 'evm', address: member.wallet.address },
    blocked: true,
  });
  await assert.rejects(
    message(messages, owner, 'matrix-query', {
      sdk: { device_keys: { [`@${member.accountId}:0xdmme.app`]: [] } },
    }),
  );
  const groupTransport = (
    op: 'matrix-upload' | 'matrix-query' | 'matrix-claim' | 'matrix-send',
    payload: Record<string, unknown>,
  ) =>
    op === 'matrix-upload'
      ? message(messages, owner, op, payload)
      : message(messages, owner, 'group-' + op, {
          groupId: joined.groupId,
          head: groupHead,
          payload,
        });
  const encrypted = await sender.encryptGroup({
    authority: ownVault(owner),
    state: joined,
    histories: participants.map((u) => [u.directory]),
    recovery,
    transport: groupTransport,
    id: crypto.randomUUID(),
    text: 'Conteúdo fictício dentro do grupo bloqueado',
  });
  const publish = (keys: typeof encrypted.keys | null) =>
    message(messages, owner, 'group-message-publish', {
      packet: encrypted.packet,
      keys,
    });
  const closed = new AccountError(409, 'Synthetic closed format.');
  db.groupMessages.setProtectedAdmission(() => Promise.reject(closed));
  await assert.rejects(publish(encrypted.keys), closed);
  db.groupMessages.setProtectedAdmission(() => Promise.resolve());
  const published = object(await publish(encrypted.keys));
  // Closing the format refuses new content, never the retry of an accepted one.
  db.groupMessages.setProtectedAdmission(() => Promise.reject(closed));
  assert.deepEqual(await publish(null), published);
  db.groupMessages.setProtectedAdmission(() => Promise.resolve());
  const page = object(
    await message(messages, member, 'group-message-page', {
      groupId: joined.groupId,
      head: groupHead,
      after: 0,
    }),
  );
  assert.equal((page['items'] as unknown[]).length, 1);
  const key = recovery[participants.indexOf(member)];
  assert.ok(key);
  const secret = await openRecoveryKey(key, ownVault(member));
  const archive = encrypted.keys.archives.find(
    (a) => a.accountId === member.accountId,
  );
  assert.ok(archive);
  try {
    const opened = await reader.decryptGroup({
      packet: encrypted.packet,
      keys: encrypted.keys,
      period: joined,
      senderEvent: owner.directory,
      exported: openRoomKey(secret, archive),
    });
    assert.equal(opened.text, 'Conteúdo fictício dentro do grupo bloqueado');
    assert.ok(Number.isSafeInteger(opened.sentAt));
  } finally {
    secret.free();
  }
  await assert.rejects(
    message(messages, outsider, 'group-message-page', {
      groupId: joined.groupId,
      head: groupHead,
      after: 0,
    }),
  );
  await assert.rejects(
    message(messages, member, 'group-message-received', {
      groupId: joined.groupId,
      head: groupHead,
      items: [{ id: encrypted.packet.id, hash: 'a'.repeat(64) }],
    }),
  );
  const wakeups: string[][] = [];
  const unobserve = db.changes.observe({
    notify: (change) => wakeups.push([...change.accounts]),
    failed: () => assert.fail('Falha no aviso de recebimento.'),
  });
  try {
    const receipt = {
      groupId: joined.groupId,
      head: groupHead,
      items: [{ id: encrypted.packet.id, hash: published['hash'] }],
    };
    await message(messages, member, 'group-message-received', receipt);
    assert.deepEqual(wakeups, [[owner.accountId]]);
    await message(messages, member, 'group-message-received', receipt);
    assert.deepEqual(
      wakeups,
      [[owner.accountId]],
      'ACK repetido não gera novo aviso',
    );
    wakeups.length = 0;
    for (const user of [member, outsider])
      await db.contacts.withMessageAuthority(authority(user), (client) =>
        db.groups.announceRecipient(client, user.accountId),
      );
    assert.deepEqual(
      wakeups,
      [[owner.accountId]],
      'A ready device is announced to fellow members only.',
    );
  } finally {
    unobserve();
  }
  const delivered = await inspector.query<{
    pending: number;
    received: number;
  }>(
    'SELECT cardinality(pending_accounts) AS pending,cardinality(received_accounts) AS received FROM hash_talk.group_packets WHERE id=$1',
    [encrypted.packet.id],
  );
  assert.deepEqual(delivered.rows[0], { pending: 0, received: 2 });
  await t.test(
    'encrypted name is published only by administrators and never counts as an unread message',
    async () => {
      const make = async (u: User, m: MessageCrypto) =>
        m.encryptGroup({
          authority: ownVault(u),
          state: joined,
          histories: participants.map((p) => [p.directory]),
          recovery,
          transport: (op, payload) =>
            op === 'matrix-upload'
              ? message(messages, u, op, payload)
              : message(messages, u, 'group-' + op, {
                  groupId: joined.groupId,
                  head: groupHead,
                  payload,
                }),
          id: crypto.randomUUID(),
          text: JSON.stringify({
            version: 1,
            title: 'Grupo sintético',
            photo: fixtureGroupPhoto(),
          }),
          kind: 'profile',
        });
      const refused = await make(member, reader);
      await assert.rejects(
        message(messages, member, 'group-message-publish', {
          packet: refused.packet,
          keys: refused.keys,
        }),
        { status: 403 },
      );
      const profile = await make(owner, sender);
      await message(messages, owner, 'group-message-publish', {
        packet: profile.packet,
        keys: profile.keys,
      });
      const page = object(
        await message(messages, member, 'group-profile', {
          groupId: joined.groupId,
          head: groupHead,
        }),
      );
      assert.equal(
        (page['items'] as { id: string }[])[0]?.id,
        profile.packet.id,
      );
      assert.equal(JSON.stringify(page).includes('Grupo sintético'), false);
      // The latest profile must be selected by the numeric identity even when
      // its textual representation crosses a decimal boundary.
      const serial = await inspector.query<{ sequence: string }>(
        "SELECT nextval(pg_get_serial_sequence('hash_talk.group_packets','sequence')::regclass)::text AS sequence",
      );
      const nextBoundary =
        10 ** String(Number(serial.rows[0]!.sequence) + 2).length;
      await inspector.query(
        "SELECT setval(pg_get_serial_sequence('hash_talk.group_packets','sequence')::regclass,$1,false)",
        [nextBoundary - 1],
      );
      const before = await make(owner, sender);
      await message(messages, owner, 'group-message-publish', {
        packet: before.packet,
        keys: before.keys,
      });
      const after = await make(owner, sender);
      await message(messages, owner, 'group-message-publish', {
        packet: after.packet,
        keys: after.keys,
      });
      const latest = object(
        await message(messages, member, 'group-profile', {
          groupId: joined.groupId,
          head: groupHead,
        }),
      );
      assert.equal(
        (latest['items'] as { id: string }[])[0]?.id,
        after.packet.id,
      );
    },
  );
  await t.test(
    'group controls preserve privacy, mute and receipt before reading',
    async () => {
      const scope = { groupId: joined.groupId, head: groupHead },
        ids = [encrypted.packet.id];
      const state = object(
        await message(messages, member, 'group-daily-state', scope),
      );
      assert.equal(state['unread'], 1);
      const pushAuthority = { session: member.session, directory: member.head };
      await db.daily.subscribe(pushAuthority, {
        endpoint: 'https://web.push.apple.com/synthetic-group-notification',
        keys: { p256dh: 'synthetic', auth: 'synthetic' },
      });
      assert.deepEqual(await db.daily.privateCandidates(pushAuthority), [
        { kind: 'group', id: encrypted.packet.id, group: joined.groupId },
      ]);
      await assert.rejects(
        message(messages, outsider, 'group-daily-states', { groups: [scope] }),
        { status: 409 },
      );
      assert.equal(
        (
          (await message(messages, member, 'group-daily-states', {
            groups: [scope],
          })) as unknown[]
        ).length,
        1,
      );
      await message(messages, member, 'group-daily-mute', {
        ...scope,
        revision: 0,
        mutedUntil: Date.now() + 86400000,
      });
      assert.deepEqual(
        await db.daily.privateCandidates(pushAuthority),
        [],
        'Muted group content cannot be used in a detailed notification',
      );
      await assert.rejects(
        message(messages, member, 'group-daily-mute', {
          ...scope,
          revision: 0,
          mutedUntil: 0,
        }),
        { status: 409 },
      );
      await assert.rejects(
        message(messages, outsider, 'group-daily-dismiss-notifications', scope),
        { status: 403 },
      );
      await message(
        messages,
        member,
        'group-daily-dismiss-notifications',
        scope,
      );
      assert.equal(
        object(await message(messages, member, 'group-daily-state', scope))[
          'unread'
        ],
        0,
      );
      assert.equal(
        (
          await inspector.query(
            'SELECT 1 FROM hash_talk.group_reads WHERE account_id=$1 AND message_id=$2',
            [member.session.accountId, ids[0]],
          )
        ).rowCount,
        0,
      );

      await message(messages, member, 'group-daily-read', { ...scope, ids });
      assert.equal(
        object(await message(messages, member, 'group-daily-state', scope))[
          'unread'
        ],
        0,
      );
      const read = async () =>
        (
          (await message(messages, owner, 'group-daily-receipts', {
            ...scope,
            ids,
          })) as { read: boolean; received: boolean }[]
        )[0];
      assert.deepEqual(await read(), {
        id: ids[0],
        received: true,
        read: false,
      });
      const preferences = {
        online: false,
        lastSeen: false,
        readReceipts: true,
      };
      await message(messages, member, 'daily-configure', {
        revision: member.session.profileRevision,
        preferences,
      });
      assert.equal((await read())?.read, false);
      await message(messages, member, 'group-daily-read', { ...scope, ids });
      assert.equal((await read())?.read, true);
      await message(messages, member, 'daily-configure', {
        revision: member.session.profileRevision,
        preferences: { ...preferences, readReceipts: false },
      });
      await message(messages, member, 'daily-configure', {
        revision: member.session.profileRevision,
        preferences,
      });
      assert.equal((await read())?.read, false);
      assert.equal(
        await message(messages, owner, 'group-message-accepted', {
          ...scope,
          id: encrypted.packet.id,
          hash: published['hash'],
        }),
        true,
      );
      await assert.rejects(
        message(messages, owner, 'group-message-accepted', {
          ...scope,
          id: encrypted.packet.id,
          hash: 'a'.repeat(64),
        }),
        { status: 409 },
      );
    },
  );
  const repeated = await sender.encryptGroup({
    authority: ownVault(owner),
    state: joined,
    histories: participants.map((u) => [u.directory]),
    recovery,
    transport: groupTransport,
    id: crypto.randomUUID(),
    text: 'Outra mensagem sem duplicar a recuperação',
  });
  await message(messages, owner, 'group-message-publish', {
    packet: repeated.packet,
    keys: null,
  });
  await t.test(
    'own edits and deletions use deltas, preserve other messages and reject third parties',
    async () => {
      const scope = { groupId: joined.groupId, head: groupHead };
      const original = await sender.encryptGroup({
        authority: ownVault(owner),
        state: joined,
        histories: participants.map((u) => [u.directory]),
        recovery,
        transport: groupTransport,
        id: crypto.randomUUID(),
        text: 'Original para alterar',
      });
      await message(messages, owner, 'group-message-publish', {
        packet: original.packet,
        keys: original.keys,
      });
      const hash = await digest(canonical(original.packet));
      const before = object(
        await message(messages, member, 'group-message-snapshot', scope),
      );
      const unreadBefore = object(
        await message(messages, member, 'group-daily-state', scope),
      )['unread'];
      const relation = {
        id: original.packet.id,
        hash,
        author: owner.accountId,
        type: 'edit' as const,
      };
      const edited = await sender.encryptGroup({
        authority: ownVault(owner),
        state: joined,
        histories: participants.map((u) => [u.directory]),
        recovery,
        transport: groupTransport,
        id: crypto.randomUUID(),
        text: 'Texto alterado',
        relation,
      });
      await message(messages, owner, 'group-message-publish', {
        packet: edited.packet,
        keys: edited.keys,
      });
      assert.equal(
        await message(messages, member, 'group-message-available', {
          ...scope,
          id: original.packet.id,
          hash,
        }),
        true,
      );
      const after = object(
        await message(messages, member, 'group-message-snapshot', scope),
      );
      assert.equal(
        object(await message(messages, member, 'group-daily-state', scope))[
          'unread'
        ],
        unreadBefore,
      );
      const delta = object(
        await message(messages, member, 'group-message-changes', {
          ...scope,
          revision: after['revision'],
          from: before['revision'],
          after: before['revision'],
        }),
      );
      assert.equal(delta['reset'], false);
      assert.deepEqual(
        (delta['items'] as { id: string }[]).map((row) => row.id),
        [edited.packet.id],
      );
      // One delta request answers exactly what the three separate requests
      // answer for the same cut.
      const combined = object(
        await message(messages, member, 'group-message-delta', {
          ...scope,
          from: before['revision'],
        }),
      );
      assert.deepEqual(combined['snapshot'], after);
      assert.deepEqual(combined['changes'], delta);
      const cut = {
        ...scope,
        revision: after['revision'],
        anchor: after['anchor'],
        invalidation: after['invalidation'],
      };
      assert.deepEqual(combined['objects'], {
        ids: [edited.packet.id],
        page: await message(messages, member, 'group-message-objects', {
          ...cut,
          ids: [edited.packet.id],
        }),
      });
      await assert.rejects(
        message(messages, outsider, 'group-message-delta', {
          ...scope,
          from: before['revision'],
        }),
      );
      await message(messages, owner, 'group-message-publish', {
        packet: edited.packet,
        keys: null,
      });
      assert.deepEqual(
        await message(messages, member, 'group-message-snapshot', scope),
        after,
      );
      await assert.rejects(
        message(messages, member, 'group-message-delete', {
          ...scope,
          id: original.packet.id,
          hash,
          revision: 1,
        }),
        { status: 403 },
      );
      const deletionSignals: unknown[] = [];
      const stopDeletionSignals = db.changes.subscribe({
        notify: (change) =>
          deletionSignals.push({
            accounts: change.accounts,
            categories: change.categories,
            removed: change.removed,
          }),
        failed: () => assert.fail('Deletion signal failed'),
      });
      try {
        await message(messages, owner, 'group-message-delete', {
          ...scope,
          id: original.packet.id,
          hash,
          revision: owner.directory.revision,
        });
        assert.deepEqual(deletionSignals, [
          {
            accounts: joined.members.map((member) => member.accountId),
            categories: ['group-messages'],
            removed: true,
          },
        ]);
      } finally {
        stopDeletionSignals();
      }
      assert.equal(
        await message(messages, member, 'group-message-available', {
          ...scope,
          id: original.packet.id,
          hash,
        }),
        false,
      );
      const deleted = object(
        await message(messages, member, 'group-message-snapshot', scope),
      );
      const changes = object(
        await message(messages, member, 'group-message-changes', {
          ...scope,
          revision: deleted['revision'],
          from: after['revision'],
          after: after['revision'],
        }),
      );
      const rows = changes['items'] as {
        id: string;
        hash: string;
        sender: string;
        deletion: unknown;
        relation?: typeof relation;
      }[];
      assert.deepEqual(
        new Set(rows.map((row) => row.id)),
        new Set([original.packet.id, edited.packet.id]),
      );
      const afterDeletion = object(
        await message(messages, member, 'group-message-delta', {
          ...scope,
          from: after['revision'],
        }),
      );
      assert.deepEqual(afterDeletion['changes'], changes);
      assert.equal(
        afterDeletion['objects'],
        null,
        'Deleted messages need only their index rows',
      );
      for (const row of rows)
        await verifyGroupDeletion(
          row.deletion,
          { ...row, groupId: joined.groupId },
          [owner.directory],
        );
      const intact = await inspector.query(
        'SELECT 1 FROM hash_talk.group_packets WHERE id=$1 AND body IS NOT NULL',
        [repeated.packet.id],
      );
      assert.equal(intact.rowCount, 1);
      await assert.rejects(
        message(messages, outsider, 'group-message-changes', {
          ...scope,
          revision: deleted['revision'],
          from: after['revision'],
          after: after['revision'],
        }),
      );
      await assert.rejects(
        message(messages, member, 'group-message-confirm', {
          ...scope,
          revision: after['revision'],
        }),
        { status: 409 },
      );
      await message(messages, owner, 'group-message-delete', {
        ...scope,
        id: original.packet.id,
        hash,
        revision: owner.directory.revision,
      });
      assert.deepEqual(
        await message(messages, member, 'group-message-snapshot', scope),
        deleted,
      );
    },
  );
  await t.test(
    'a finite cut survives later appends and edits, bounds every read and still fences removals',
    async () => {
      const scope = { groupId: joined.groupId, head: groupHead };
      const publish = async (
        text: string,
        relation?: NonNullable<typeof repeated.packet.relation>,
      ) => {
        const encrypted = await sender.encryptGroup({
          authority: ownVault(owner),
          state: joined,
          histories: participants.map((u) => [u.directory]),
          recovery,
          transport: groupTransport,
          id: crypto.randomUUID(),
          text,
          ...(relation ? { relation } : {}),
        });
        await message(messages, owner, 'group-message-publish', {
          packet: encrypted.packet,
          keys: encrypted.keys,
        });
        return encrypted.packet;
      };
      const ids = (value: unknown) =>
        (object(value)['items'] as { id: string }[]).map((row) => row.id);
      const sequence = await inspector.query<{ cache: string }>(
        "SELECT seqcache::text AS cache FROM pg_sequence WHERE seqrelid=pg_get_serial_sequence('hash_talk.group_packets','sequence')::regclass",
      );
      assert.equal(sequence.rows[0]?.cache, '1');
      const first = await publish('Before the cut');
      const firstHash = await digest(canonical(first));
      const cut = object(
        await message(messages, member, 'group-message-snapshot', scope),
      );
      const finite = {
        ...scope,
        revision: cut['revision'],
        anchor: cut['anchor'],
        invalidation: cut['invalidation'],
      };
      const later = await publish('After the cut');
      const edit = await publish('Edited after the cut', {
        id: first.id,
        hash: firstHash,
        author: owner.accountId,
        type: 'edit',
      });
      await assert.rejects(
        message(messages, member, 'group-message-confirm', {
          ...scope,
          revision: cut['revision'],
        }),
        { status: 409 },
        'a v1 scope keeps revision equality',
      );
      const indexed: string[] = [];
      for (let after = 0, page = 0; page < 64; page++) {
        const raw = object(
          await message(messages, member, 'group-message-index', {
            ...finite,
            after,
          }),
        );
        indexed.push(...ids(raw));
        if (raw['next'] === null) break;
        after = Number(raw['next']);
      }
      assert.ok(indexed.includes(first.id));
      assert.ok(!indexed.includes(later.id) && !indexed.includes(edit.id));
      assert.deepEqual(
        ids(
          await message(messages, member, 'group-message-objects', {
            ...finite,
            ids: [first.id, later.id],
          }),
        ),
        [first.id],
      );
      const recent = ids(
        await message(messages, member, 'group-message-recent', {
          ...scope,
          before: null,
          anchor: cut['anchor'],
        }),
      );
      assert.ok(recent.includes(first.id) && !recent.includes(later.id));
      const range = { direction: 'newer', cursor: cut['anchor'], limit: 12 };
      assert.deepEqual(
        ids(
          await message(messages, member, 'group-message-recent', {
            ...scope,
            before: null,
            anchor: cut['anchor'],
            slice: range,
          }),
        ),
        [],
        'the newer direction is bounded by the finite group cut',
      );
      assert.deepEqual(
        ids(
          await message(messages, member, 'group-message-recent', {
            ...scope,
            before: null,
            slice: range,
          }),
        ),
        [later.id],
        'the newer direction returns live roots without edit packets',
      );
      assert.deepEqual(
        object(
          await message(messages, member, 'group-message-relations', {
            ...finite,
            ids: [first.id],
          }),
        )['ids'],
        [],
        'an edit after the cut belongs to its successor',
      );
      await message(messages, member, 'group-message-confirm', finite);
      const next = object(
        await message(messages, member, 'group-message-snapshot', scope),
      );
      const successor = {
        ...scope,
        revision: next['revision'],
        anchor: next['anchor'],
        invalidation: next['invalidation'],
      };
      const delta = object(
        await message(messages, member, 'group-message-changes', {
          ...successor,
          from: cut['revision'],
          after: cut['revision'],
        }),
      );
      assert.equal(delta['reset'], false);
      assert.deepEqual(new Set(ids(delta)), new Set([later.id, edit.id]));
      await message(messages, owner, 'group-message-delete', {
        ...scope,
        id: later.id,
        hash: await digest(canonical(later)),
        revision: owner.directory.revision,
      });
      await assert.rejects(
        message(messages, member, 'group-message-confirm', successor),
        { status: 409 },
        'a later removal still rejects the cut',
      );
      const fenced = object(
        await message(messages, member, 'group-message-snapshot', scope),
      );
      assert.equal(fenced['invalidation'], fenced['revision']);
      await message(messages, member, 'group-message-confirm', {
        ...scope,
        revision: fenced['revision'],
        anchor: fenced['anchor'],
        invalidation: fenced['invalidation'],
      });
    },
  );
  await t.test(
    'original accepts up to 64 edits and rejects the next without changing the snapshot',
    async () => {
      const make = (
        text: string,
        relation?: NonNullable<typeof repeated.packet.relation>,
      ) =>
        sender.encryptGroup({
          authority: ownVault(owner),
          state: joined,
          histories: participants.map((u) => [u.directory]),
          recovery,
          transport: groupTransport,
          id: crypto.randomUUID(),
          text,
          ...(relation ? { relation } : {}),
        });
      const root = await make('Limite de edições');
      await message(messages, owner, 'group-message-publish', {
        packet: root.packet,
        keys: root.keys,
      });
      const relation = {
        id: root.packet.id,
        hash: await digest(canonical(root.packet)),
        author: owner.accountId,
        type: 'edit' as const,
      };
      for (let i = 0; i < 64; i++) {
        const edit = await make(`Versão ${i}`, relation);
        await message(messages, owner, 'group-message-publish', {
          packet: edit.packet,
          keys: null,
        });
      }
      const scope = { groupId: joined.groupId, head: groupHead },
        before = await message(
          messages,
          member,
          'group-message-snapshot',
          scope,
        );
      const refused = await make('Excedida', relation);
      await assert.rejects(
        message(messages, owner, 'group-message-publish', {
          packet: refused.packet,
          keys: null,
        }),
        { status: 413 },
      );
      assert.deepEqual(
        await message(messages, member, 'group-message-snapshot', scope),
        before,
      );
      await message(messages, owner, 'group-message-delete', {
        ...scope,
        id: root.packet.id,
        hash: relation.hash,
        revision: owner.directory.revision,
      });
      const live = await inspector.query(
        "SELECT 1 FROM hash_talk.group_packets WHERE group_id=$1 AND (id=$2 OR relation->>'id'=$2::text) AND body IS NOT NULL",
        [joined.groupId, root.packet.id],
      );
      assert.equal(live.rowCount, 0);
    },
  );
  const bundles = await inspector.query<{ count: number }>(
    'SELECT count(*)::integer AS count FROM hash_talk.group_key_sets WHERE group_id=$1',
    [joined.groupId],
  );
  assert.equal(bundles.rows[0]?.count, 1);
  const photo = Uint8Array.from(
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3xkAAAAASUVORK5CYII=',
      'base64',
    ),
  );
  const sealed = await sealFile(photo);
  const mediaMessage = await sender.encryptGroup({
    authority: ownVault(owner),
    state: joined,
    histories: participants.map((u) => [u.directory]),
    recovery,
    transport: groupTransport,
    id: crypto.randomUUID(),
    kind: 'attachment',
    text: JSON.stringify({
      version: 1,
      name: 'foto.png',
      type: 'image/png',
      caption: 'Foto sintética',
      image: true,
      file: sealed.file,
      thumbnail: null,
    }),
  });
  const mediaScope = { groupId: joined.groupId, head: groupHead };
  const mediaReserve = {
    ...mediaScope,
    message: mediaMessage.packet.id,
    refs: [sealed.file.ref],
  };
  // Group chats admit 10 MB files (16/10/2026); larger references are refused.
  const largeRef = (bytes: number) => ({
    id: crypto.randomUUID(),
    hash: 'd'.repeat(64),
    bytes,
    parts: Array.from({ length: Math.ceil(bytes / partLimit) }, (_, i) => ({
      hash: 'e'.repeat(64),
      bytes: Math.min(partLimit, bytes - i * partLimit),
    })),
  });
  const largeMessage = { ...mediaScope, message: crypto.randomUUID() };
  await assert.rejects(
    message(messages, owner, 'group-attachment-reserve', {
      ...largeMessage,
      refs: [largeRef(chatFileLimit + 1)],
    }),
  );
  await completeLargeGroupUpload(largeMessage, (operation, data) =>
    message(messages, owner, operation, data),
  );
  await assert.rejects(
    message(messages, outsider, 'group-attachment-reserve', mediaReserve),
  );
  await withPendingUploadPressure(
    inspector,
    {
      sender: owner.accountId,
      recipient: member.accountId,
      ref: sealed.file.ref,
    },
    () => message(messages, owner, 'group-attachment-reserve', mediaReserve),
  );
  await assert.rejects(
    message(messages, owner, 'group-message-publish', {
      packet: mediaMessage.packet,
      keys: null,
    }),
  );
  const badBytes = sealed.bytes.slice();
  badBytes[0] = (badBytes[0] ?? 0) ^ 1;
  await assert.rejects(
    message(messages, owner, 'group-attachment-part', {
      ...mediaScope,
      id: sealed.file.ref.id,
      index: 0,
      ciphertext: encode(badBytes),
    }),
  );
  await message(messages, owner, 'group-attachment-part', {
    ...mediaScope,
    id: sealed.file.ref.id,
    index: 0,
    ciphertext: encode(sealed.bytes),
  });
  await message(messages, owner, 'group-attachment-finish', {
    ...mediaScope,
    id: sealed.file.ref.id,
  });
  await message(messages, owner, 'group-message-publish', {
    packet: mediaMessage.packet,
    keys: null,
  });
  const mediaRead = {
    ...mediaScope,
    message: mediaMessage.packet.id,
    id: sealed.file.ref.id,
    index: 0,
  };
  const downloaded = object(
    await message(messages, member, 'group-attachment-get', mediaRead),
  );
  assert.deepEqual(
    await openFile(sealed.file, base64(downloaded['ciphertext'], partLimit)),
    photo,
  );
  await assert.rejects(
    message(messages, outsider, 'group-attachment-get', mediaRead),
  );
  await assert.rejects(
    message(messages, member, 'group-vault-clear', mediaScope),
  );
  await t.test(
    'cleanup gives 24h notice, freezes the oldest, preserves text and never invents delivery',
    async () => {
      // Synthetic rows cover the current threshold without allocating the media quota on disk.
      const synthetic = Array.from(
        { length: Math.ceil(groupMediaWarning / 3_000_000) },
        () => ({
          id: crypto.randomUUID(),
          message_id: crypto.randomUUID(),
          descriptor: attachmentRef({
            id: crypto.randomUUID(),
            hash: 'f'.repeat(64),
            bytes: 3_000_000,
            parts: Array.from({ length: 12 }, (_, i) => ({
              hash: 'f'.repeat(64),
              bytes: Math.min(partLimit, 3_000_000 - i * partLimit),
            })),
          }),
        }),
      );
      await inspector.query(
        "INSERT INTO hash_talk.group_media(id,group_id,epoch,message_id,sender,descriptor,bytes,text_charge,charge,status,accepted_at) SELECT r.id,$1,$2,r.message_id,$3,r.descriptor,3000000,4096,3004096,'accepted',clock_timestamp() FROM jsonb_to_recordset($4::jsonb) AS r(id uuid,message_id uuid,descriptor jsonb)",
        [
          joined.groupId,
          joined.epoch,
          owner.accountId,
          JSON.stringify(synthetic),
        ],
      );
      const nearFull = synthetic
        .slice(
          0,
          Math.floor((groupMediaQuota - groupMediaWarning) / 3_000_000) - 1,
        )
        .map((r) => ({
          ...r,
          id: crypto.randomUUID(),
          message_id: crypto.randomUUID(),
        }));
      await inspector.query(
        "INSERT INTO hash_talk.group_media(id,group_id,epoch,message_id,sender,descriptor,bytes,text_charge,charge,status,accepted_at) SELECT r.id,$1,$2,r.message_id,$3,r.descriptor,3000000,4096,3004096,'accepted',clock_timestamp() FROM jsonb_to_recordset($4::jsonb) AS r(id uuid,message_id uuid,descriptor jsonb)",
        [
          joined.groupId,
          joined.epoch,
          owner.accountId,
          JSON.stringify(nearFull),
        ],
      );
      const refused = attachmentRef({
        ...synthetic[0]?.descriptor,
        id: crypto.randomUUID(),
      });
      await assert.rejects(
        db.groupMedia.reserve(authority(owner), {
          ...mediaScope,
          message: crypto.randomUUID(),
          refs: [refused],
        }),
        { status: 413 },
      );
      assert.equal(
        (
          await inspector.query(
            'SELECT 1 FROM hash_talk.group_media WHERE id=$1',
            [refused.id],
          )
        ).rowCount,
        0,
      );
      await inspector.query(
        'DELETE FROM hash_talk.group_media WHERE id=ANY($1::uuid[])',
        [nearFull.map((r) => r.id)],
      );
      // Selection remains batched at 64; the larger quota needs multiple bounded ticks.
      for (let i = 0; i < 4; i++) await db.groupRetention.tick();
      const notice = object(
        await message(messages, member, 'group-cleanup-notice', {
          ...mediaScope,
          after: 0,
        }),
      );
      const warning = object(notice['notice']);
      const state = object(
        await message(messages, member, 'group-daily-state', mediaScope),
      );
      assert.equal(Number(state['cleanupDueAt']), warning['dueAt']);
      assert.equal(state['cleanupBytes'], warning['bytes']);
      assert.ok(Number(warning['dueAt']) >= Date.now() + 86_390_000);
      const selected = await inspector.query<{ ids: string[]; bytes: number }>(
        'SELECT array_agg(id ORDER BY sequence) AS ids,sum(bytes)::integer AS bytes FROM hash_talk.group_media WHERE group_id=$1 AND cleanup=$2',
        [joined.groupId, warning['id']],
      );
      const selection = selected.rows[0];
      assert.ok(selection);
      assert.ok(selection.bytes >= groupMediaWarning - groupMediaTarget);
      assert.ok(
        selection.bytes < groupMediaWarning - groupMediaTarget + 3_000_100,
      );
      await db.groupRetention.tick();
      const frozen = await inspector.query<{ ids: string[] }>(
        'SELECT array_agg(id ORDER BY sequence) AS ids FROM hash_talk.group_media WHERE group_id=$1 AND cleanup=$2',
        [joined.groupId, warning['id']],
      );
      assert.deepEqual(frozen.rows[0]?.ids, selection.ids);
      await inspector.query(
        "UPDATE hash_talk.group_cleanups SET due_at=clock_timestamp()-interval '1 second' WHERE group_id=$1",
        [joined.groupId],
      );
      // Advance the fair maintenance cursor, then collect the frozen selection.
      await db.groupRetention.tick();
      await db.groupRetention.tick();
      await assert.rejects(
        message(messages, member, 'group-attachment-get', mediaRead),
      );
      const preserved = await inspector.query<{
        body: unknown;
        pending: number;
      }>(
        'SELECT body,cardinality(pending_accounts) AS pending FROM hash_talk.group_packets WHERE id=$1',
        [mediaMessage.packet.id],
      );
      assert.ok(preserved.rows[0]?.body);
      assert.equal(preserved.rows[0]?.pending, 1);
      const textPreserved = await inspector.query(
        'SELECT 1 FROM hash_talk.group_packets WHERE id=$1 AND body IS NOT NULL',
        [repeated.packet.id],
      );
      assert.equal(textPreserved.rowCount, 1);
      await messages.cleanAttachments();
      const physical = await inspector.query(
        'SELECT 1 FROM hash_talk.group_media WHERE id=$1',
        [sealed.file.ref.id],
      );
      assert.equal(physical.rowCount, 0);
    },
  );
  await assert.rejects(
    message(messages, owner, 'group-directory', {
      groupId: joined.groupId,
      head: groupHead,
      accounts: [{ accountId: outsider.accountId, after: 0 }],
    }),
  );
  const directory = object(
    await message(messages, member, 'group-directory', {
      groupId: joined.groupId,
      head: groupHead,
      accounts: participants.map((u) => ({ accountId: u.accountId, after: 0 })),
    }),
  );
  assert.equal((directory['directories'] as unknown[]).length, 2);
  assert.equal((directory['recovery'] as unknown[]).length, 2);
  await t.test(
    'co-member wallets: members only, wallet discovery only, never across a block',
    async () => {
      const wallets = async (u: User, accounts: string[]) =>
        object(
          await message(messages, u, 'group-member-wallets', {
            groupId: joined.groupId,
            accounts,
          }),
        )['items'];
      await assert.rejects(
        message(messages, outsider, 'group-member-wallets', {
          groupId: joined.groupId,
          accounts: [owner.accountId],
        }),
      );
      // The owner accepts invitations only; the member blocked side stays private.
      assert.deepEqual(await wallets(member, [owner.accountId]), []);
      assert.deepEqual(
        await wallets(owner, [member.accountId, outsider.accountId]),
        [],
        'a block hides the wallet and a non-member is never returned',
      );
      await changeContact(owner, 'block', {
        wallet: { ecosystem: 'evm', address: member.wallet.address },
        blocked: false,
      });
      try {
        assert.deepEqual(
          await wallets(owner, [member.accountId, outsider.accountId]),
          [
            {
              accountId: member.accountId,
              ecosystem: 'evm',
              address: member.wallet.address.toLowerCase(),
            },
          ],
        );
        assert.deepEqual(await wallets(member, [owner.accountId]), []);
      } finally {
        await changeContact(owner, 'block', {
          wallet: { ecosystem: 'evm', address: member.wallet.address },
          blocked: true,
        });
      }
    },
  );
  await t.test(
    'free creation exceeds the old cap and transfer requires neither balance nor slots',
    async () => {
      for (let i = 0; i < 3; i++) {
        // Simulate elapsed time only for this synthetic account; preserve the real frequency checks.
        await inspector.query(
          "UPDATE hash_talk.group_creation_window SET created_at=clock_timestamp()-interval '2 minutes' WHERE account_id=$1",
          [member.accountId],
        );
        await message(publicMessages, member, 'group-commit', {
          event: await event(member, null),
        });
      }
      assert.equal(
        (await db.groups.list(authority(member), null)).items.length,
        4,
      );
    },
  );
  const transfer = await proposal(owner, joined, member, 'transfer');
  const transferred = await event(member, joined, {
    kind: 'transfer',
    target: member.accountId,
    owner: member.accountId,
    consent: transfer,
    members: joined.members.map((m) => ({
      ...m,
      role: m.accountId === member.accountId ? 'owner' : 'member',
    })),
  });
  await message(publicMessages, member, 'group-commit', { event: transferred });
  assert.equal(
    (await db.groups.current(authority(member), first.groupId)).owner,
    member.accountId,
  );
  await assert.rejects(
    db.groups.propose(authority(owner), {
      ...transfer,
      id: crypto.randomUUID(),
      head: await groupEventHash(transferred),
    }),
  );
  await assert.rejects(db.groups.commit(authority(owner), { event: joined }));
  const left = await event(owner, transferred, {
    kind: 'leave',
    target: owner.accountId,
    members: transferred.members.filter((m) => m.accountId !== owner.accountId),
  });
  await db.groups.commit(authority(owner), { event: left });
  await assert.rejects(
    message(messages, owner, 'group-attachment-get', {
      ...mediaRead,
      head: await groupEventHash(left),
    }),
  );
  await assert.rejects(
    message(messages, owner, 'group-message-page', {
      groupId: first.groupId,
      head: await groupEventHash(left),
      after: 0,
    }),
  );
  await assert.rejects(
    db.groups.history(authority(owner), { groupId: first.groupId, after: 0 }),
  );
  const deleted = await event(member, left, {
    kind: 'delete',
    target: null,
    members: [],
  });
  await message(messages, member, 'group-vault-clear', {
    groupId: left.groupId,
    head: await groupEventHash(left),
  });
  await db.groupRetention.tick();
  await db.groupRetention.tick();
  assert.equal(
    (
      await inspector.query(
        'SELECT 1 FROM hash_talk.group_packets WHERE group_id=$1 AND body IS NOT NULL',
        [left.groupId],
      )
    ).rowCount,
    0,
  );
  assert.equal(
    (
      await inspector.query(
        'SELECT 1 FROM hash_talk.group_key_sets WHERE group_id=$1',
        [left.groupId],
      )
    ).rowCount,
    0,
  );
  await db.groups.commit(authority(member), { event: deleted });
  await messages.cleanAttachments();
  assert.equal(
    (
      await stat(join(mediaDirectory, `group-${deleted.groupId}`))
    ).isDirectory(),
    true,
  );
  let retired = false;
  for (let pass = 0; pass < 64 && !retired; pass++) {
    await messages.cleanAttachments();
    const row = (
      await inspector.query<{
        clearing: boolean;
        media_scope_retired: boolean;
      }>(
        'SELECT clearing,media_scope_retired FROM hash_talk.groups WHERE id=$1',
        [deleted.groupId],
      )
    ).rows[0];
    retired = !!row && !row.clearing && row.media_scope_retired;
  }
  assert.equal(retired, true);
  await assert.rejects(stat(join(mediaDirectory, `group-${deleted.groupId}`)), {
    code: 'ENOENT',
  });
  assert.deepEqual(
    (
      await inspector.query(
        'SELECT clearing,media_scope_retired FROM hash_talk.groups WHERE id=$1',
        [deleted.groupId],
      )
    ).rows[0],
    { clearing: false, media_scope_retired: true },
  );
  assert.equal((await db.groups.list(authority(member), null)).items.length, 3);
  const second = await event(owner, null);
  await assert.rejects(
    db.groups.commit(authority(owner), {
      event: second,
    }),
    /Creation limit/u,
  );
  const events = await inspector.query<{ count: number }>(
    'SELECT count(*)::integer AS count FROM hash_talk.group_events WHERE group_id=$1',
    [first.groupId],
  );
  assert.equal(events.rows[0]?.count, 5);
});
import { withPendingUploadPressure } from './upload-pressure-fixture.ts';
