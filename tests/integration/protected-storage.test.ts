import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { protectedBackupCleanup } from '../../src/server/openmls-pilot/direct-backup.ts';
import { latestProtectedMessages } from '../../src/server/openmls-pilot/latest-messages.ts';
import type { GroupEvent } from '../../src/shared/groups/index.ts';
import { groupEventHash } from '../../src/shared/groups/index.ts';
import { assertGroupReconciled } from '../fixtures/group-quota-database.ts';
import {
  messagePair,
  messageUser,
} from '../fixtures/message-allocation-database.ts';
import type { MessageUser } from '../fixtures/message-allocation-database.ts';
import { messageReceiptFixture } from '../fixtures/message-receipt-database.ts';
import type { MessageReceiptFixture } from '../fixtures/message-receipt-database.ts';
import {
  accept,
  message,
  proof,
} from '../fixtures/message-removal-database.ts';
import { selection } from '../fixtures/personal-cleanup-database.ts';
import {
  enroll,
  protectedMessage,
  protectedHash as hash,
  seedHistory,
  seedStages,
} from '../fixtures/protected-storage-database.ts';

function delivery(c: MessageReceiptFixture, id: string) {
  return c.inspector
    .query<{
      sender_charge: string;
      recipient_charge: string;
      collected: boolean;
      grants: number;
    }>(
      `SELECT sender_charge,recipient_charge,copy='{}'::jsonb AS collected,
         (SELECT count(*)::integer FROM hash_talk.protected_grants g WHERE g.message_id=m.id) AS grants
       FROM hash_talk.protected_deliveries m WHERE id=$1`,
      [id],
    )
    .then(({ rows }) => rows[0]);
}

/** The historical reference knows only the earlier formats, so this compares
 * the ledger with the totals that every charged table feeds. */
async function assertPersonalReconciled(c: MessageReceiptFixture) {
  const { rows } = await c.inspector.query(
    `SELECT account_id,q.used_bytes AS ledger,t.used_bytes AS total
     FROM hash_talk.account_quota_usage q FULL JOIN hash_talk.account_quota_totals t USING(account_id)
     WHERE q.used_bytes IS DISTINCT FROM t.used_bytes`,
  );
  assert.deepEqual(rows, []);
}

await test('personal cleanup accepts protected messages beside every earlier kind in volume mode', async (t) => {
  const c = await messageReceiptFixture(t);
  const pair = await messagePair(c);
  const { sender, recipient } = pair;
  await enroll(c.inspector, [sender, recipient]);
  c.db.backups.setProtectedMessages(protectedBackupCleanup(undefined));
  const earlier = await selection(c, pair);
  const target = await protectedMessage(c.inspector, pair);
  const mixed = [...earlier.items, target];

  await c.db.backups.clean(sender, proof(sender, mixed));
  assert.deepEqual(await delivery(c, target.id), {
    sender_charge: '0',
    recipient_charge: '2048',
    collected: false,
    grants: 1,
  });
  const native = await message(c, earlier.packet.id);
  assert.equal(native.sender_charge, 0);
  assert.equal(native.available, true);
  await assertPersonalReconciled(c);

  const receipts = () =>
    c.inspector
      .query('SELECT 1 FROM hash_talk.personal_removals')
      .then(({ rowCount }) => rowCount);
  assert.equal(await receipts(), mixed.length);
  await c.db.backups.clean(sender, proof(sender, mixed));
  assert.equal(await receipts(), mixed.length);

  // A mismatched item leaves the whole selection untouched.
  const other = await protectedMessage(c.inspector, pair);
  const before = await delivery(c, other.id);
  await assert.rejects(
    c.db.backups.clean(
      sender,
      proof(sender, [
        other,
        { kind: 'vault', id: crypto.randomUUID(), hash: 'b'.repeat(64) },
      ]),
    ),
    { status: 409 },
  );
  assert.deepEqual(await delivery(c, other.id), before);

  await c.db.backups.clean(recipient, proof(recipient, [target]));
  assert.equal((await delivery(c, target.id))?.collected, true);
  assert.equal((await delivery(c, target.id))?.grants, 0);
  await assertPersonalReconciled(c);
});

await test('the conversation list follows the newest visible message and its edits', async (t) => {
  const c = await messageReceiptFixture(t);
  const pair = await messagePair(c);
  const { sender, recipient } = pair;
  await enroll(c.inspector, [sender, recipient]);
  c.db.backups.setProtectedMessages(protectedBackupCleanup(undefined));
  const peer = recipient.session.accountId;
  const latest = async (user = sender, other = peer) =>
    (await latestProtectedMessages(c.db.contacts, user, [other])).items[0];
  assert.equal(await latest(), undefined);
  const first = await protectedMessage(c.inspector, pair);
  const second = await protectedMessage(c.inspector, pair);
  const before = await latest();
  assert.equal(before?.id, second.id);
  assert.equal(before.newest, true);

  // Both formats share one order, so a later ordinary message is noticed.
  await accept(c, pair);
  const followed = await latest();
  assert.equal(followed?.id, second.id);
  assert.equal(followed.newest, false);

  const edit = await protectedMessage(c.inspector, pair);
  await c.inspector.query(
    `UPDATE hash_talk.protected_deliveries SET copy=jsonb_set(copy,'{manifest}',coalesce(copy->'manifest','{}'::jsonb)||jsonb_build_object('relation',jsonb_build_object('id',$2::text,'type','edit'))) WHERE id=$1`,
    [edit.id, second.id],
  );
  const edited = await latest();
  assert.equal(edited?.id, second.id);
  assert.ok(BigInt(edited.revision) > BigInt(before.revision));

  // Removing it for oneself changes only the own list.
  await c.inspector.query(
    'UPDATE hash_talk.protected_deliveries SET deletion=$2 WHERE id=$1',
    [edit.id, '{}'],
  );
  await c.db.backups.clean(sender, proof(sender, [second]));
  assert.equal((await latest())?.id, first.id);
  assert.equal(
    (await latest(recipient, sender.session.accountId))?.id,
    second.id,
  );
});

async function createGroup(c: MessageReceiptFixture, users: MessageUser[]) {
  const owner = users[0]!;
  const state: GroupEvent = {
    version: 1,
    groupId: crypto.randomUUID(),
    revision: 1,
    epoch: 1,
    previous: null,
    kind: 'create',
    actor: owner.session.accountId,
    deviceId: owner.session.deviceId,
    directory: owner.directory,
    authorityRevision: 1,
    target: null,
    owner: owner.session.accountId,
    members: users
      .map((user) => ({
        accountId: user.session.accountId,
        role: user === owner ? ('owner' as const) : ('member' as const),
        joined: 1,
      }))
      .sort((a, b) => a.accountId.localeCompare(b.accountId)),
    consent: null,
    signature: Buffer.alloc(64).toString('base64'),
  };
  await c.inspector.query(
    'INSERT INTO hash_talk.groups(id,owner,revision,epoch,head,event,charge) VALUES($1,$2,1,1,$3,$4::jsonb,1024)',
    [
      state.groupId,
      state.owner,
      await groupEventHash(state),
      JSON.stringify(state),
    ],
  );
  await c.inspector.query(
    "INSERT INTO hash_talk.group_members(group_id,account_id,role,joined) SELECT $1,(m->>'accountId')::uuid,m->>'role',1 FROM jsonb_array_elements($2::jsonb) m",
    [state.groupId, JSON.stringify(state.members)],
  );
  return state.groupId;
}

await test('periodic cleanup collects only the abandoned group uploads and releases their charge', async (t) => {
  const c = await messageReceiptFixture(t);
  const users = [await messageUser(c), await messageUser(c)];
  const group = await createGroup(c, users);
  assert.equal(await c.db.protectedGroupDrafts.nextCollection(), null);
  await seedStages(c.inspector, group);
  await seedHistory(c.inspector, group);
  const due = await c.db.protectedGroupDrafts.nextCollection();
  assert.ok(due && due < Date.now());
  await c.db.protectedGroupDrafts.tick();

  const stages = await c.inspector.query<{ id: string }>(
    'SELECT id FROM hash_talk.protected_group_stages ORDER BY sequence',
  );
  assert.deepEqual(
    stages.rows.map(({ id }) => id),
    [`ready-${group}`, `open-${group}`],
  );
  const blocks = await c.inspector.query<{ hash: string }>(
    'SELECT hash FROM hash_talk.protected_group_tree_blocks',
  );
  assert.deepEqual(blocks.rows.map(({ hash }) => hash).sort(), [
    `open-${group}`,
    `ready-${group}`,
    'shared',
  ]);
  const history = await c.inspector.query(
    `SELECT (SELECT count(*)::integer FROM hash_talk.protected_group_archive_epochs WHERE ready) AS archives,
       (SELECT count(*)::integer FROM hash_talk.protected_group_archive_epochs) AS all_archives,
       (SELECT count(*)::integer FROM hash_talk.protected_group_history_copies WHERE ready) AS copies,
       (SELECT count(*)::integer FROM hash_talk.protected_group_history_copies) AS all_copies`,
  );
  assert.deepEqual(history.rows, [
    { archives: 1, all_archives: 1, copies: 1, all_copies: 2 },
  ]);
  const next = await c.db.protectedGroupDrafts.nextCollection();
  assert.ok(next && next > Date.now());
  await assertGroupReconciled(c.inspector);
});

async function refusesReservations(
  t: TestContext,
  c: MessageReceiptFixture,
  input: { user: MessageUser; group: string; peer: string },
) {
  const { user, group, peer } = input;
  const unavailable = {
    status: 404,
    message: 'Protected view-once delivery unavailable.',
  };
  const operate = (operation: string, data: Record<string, unknown>) =>
    c.db.viewOnce.operate(user, `view-once-${operation}`, data, false);
  await t.test('the group reservation and its grants', async () => {
    const scope = { scope: 'group', peer: group };
    await assert.rejects(
      operate('group-reserve', { ...scope, manifest: {} }),
      unavailable,
    );
    await assert.rejects(
      operate('group-grant', {
        ...scope,
        id: crypto.randomUUID(),
        hash,
        bundle: {},
      }),
      unavailable,
    );
  });
  await t.test('the private reservation', () =>
    assert.rejects(
      operate('protected-create', { scope: 'private', peer, manifest: {} }),
      unavailable,
    ),
  );
}

await test('protected view-once reservations exist only for accounts with protection', async (t) => {
  const c = await messageReceiptFixture(t);
  const { sender: listed, recipient: other } = await messagePair(c);
  const group = await createGroup(c, [listed, other]);
  const target = (user: MessageUser, peer: MessageUser) => ({
    user,
    group,
    peer: peer.session.accountId,
  });
  await t.test('nobody while protection is off', (t) =>
    refusesReservations(t, c, target(listed, other)),
  );
  c.db.viewOnce.setProtectedParent({
    allows: (account) => account === listed.session.accountId,
    exists: () => Promise.resolve(false),
  });
  await t.test('not an account outside the list', (t) =>
    refusesReservations(t, c, target(other, listed)),
  );
  // Past the gate, a listed account reaches the ordinary validation.
  await assert.rejects(
    c.db.viewOnce.operate(
      listed,
      'view-once-group-reserve',
      { scope: 'group', peer: group, manifest: {} },
      false,
    ),
    { status: 400 },
  );
});
