import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { AccountService } from '../../src/server/account/index.ts';
import { CommunityService } from '../../src/server/communities/index.ts';
import { Database } from '../../src/server/database/index.ts';
import { DeviceService } from '../../src/server/devices/index.ts';
import { MessageService } from '../../src/server/messages/index.ts';
import { ObjectStore } from '../../src/server/object-store/index.ts';
import { PublicProfileService } from '../../src/server/public-profile/index.ts';
import { readWebConfiguration } from '../../src/server/web-configuration/index.ts';
import { sign } from '../../src/shared/devices/index.ts';
import { messageBody } from '../../src/shared/messages/index.ts';
import { publicProfileBody } from '../../src/shared/public-profile/index.ts';
import {
  socialPage,
  socialRelation,
} from '../../src/shared/social-dm/index.ts';
import { createCommunityAccount } from './community-fixture.ts';

await test('a profile refuses new handle conversations and keeps the existing ones', async (t) => {
  const config = readWebConfiguration(process.env);
  if (!new URL(config.databaseUrl).pathname.startsWith('/hash_talk_test'))
    throw new Error('A dedicated test database is required.');
  const db = new Database(config.databaseUrl),
    inspector = new pg.Client({ connectionString: config.databaseUrl }),
    directory = await realpath(await mkdtemp(join(tmpdir(), '0xdmme-dm-'))),
    objects = new ObjectStore(directory);
  await objects.initialize();
  await db.migrate();
  await inspector.connect();
  const devices = new DeviceService(db.devices),
    profiles = new PublicProfileService(
      db.publicProfiles,
      db.devices,
      db.profileSocial,
    ),
    messages = new MessageService(db, db.devices, objects),
    accounts: string[] = [];
  t.after(async () => {
    await messages.close();
    await inspector.query(
      'DELETE FROM hash_talk.social_messages WHERE sender IN (SELECT id FROM hash_talk.public_profiles WHERE account_id=ANY($1::uuid[]))',
      [accounts],
    );
    for (const table of [
      'device_events',
      'device_directories',
      'login_sessions',
      'login_devices',
    ])
      await inspector.query(
        `DELETE FROM hash_talk.${table} WHERE account_id=ANY($1::uuid[])`,
        [accounts],
      );
    await inspector.query(
      'DELETE FROM hash_talk.accounts WHERE id=ANY($1::uuid[])',
      [accounts],
    );
    await Promise.all([inspector.end(), db.close()]);
    await rm(directory, { recursive: true });
  });
  const member = async () => {
    const person = await createCommunityAccount({
      account: new AccountService({
        store: db.authentication,
        origin: 'http://127.0.0.1',
      }),
      devices,
      profiles,
      communities: new CommunityService(db.communities, db.devices),
      accounts,
      addresses: [],
    });
    const { session } = person.login;
    const profile = await person.publicIdentity(
      `dm_${crypto.randomUUID().slice(0, 8)}`,
    );
    return {
      profile,
      async setting(operation: string, payload: Record<string, unknown>) {
        const body = { directory: person.directory, payload };
        return profiles.operate(operation, session, {
          ...body,
          signature: await sign(
            person.identity.signing,
            publicProfileBody(
              session.accountId,
              session.deviceId,
              operation,
              body,
            ),
          ),
        });
      },
      async dm(operation: string, payload: Record<string, unknown>) {
        const proof = {
          deviceId: session.deviceId,
          directory: person.directory,
          payload,
        };
        return messages.operate(`dm-${operation}`, session, {
          ...proof,
          signature: await sign(
            person.identity.signing,
            messageBody(
              session.accountId,
              session.deviceId,
              `dm-${operation}`,
              proof,
            ),
          ),
        });
      },
    };
  };
  const [closed, friend, stranger, early] = await Promise.all([
    member(),
    member(),
    member(),
    member(),
  ]);
  const message = (sender: string, recipient: string) =>
    inspector.query(
      "INSERT INTO hash_talk.social_messages(id,sender,recipient,hash,body,charge,sender_charge,recipient_charge) VALUES($1,$2,$3,$4,'{}',1,1,1)",
      [crypto.randomUUID(), sender, recipient, 'a'.repeat(64)],
    );
  const refused = {
    status: 403,
    message: 'This person does not accept new DMs.',
  };
  const target = closed.profile.id;
  await friend.dm('open', { peer: target });
  await message(friend.profile.id, target);
  // Opening the chat without writing is not a conversation yet.
  await early.dm('open', { peer: target });

  assert.equal((await profiles.page(closed.profile.handle)).acceptsDms, true);
  assert.deepEqual(await closed.setting('dm-settings-state', {}), {
    closed: false,
    revision: 0,
  });
  assert.deepEqual(
    await closed.setting('dm-settings', { closed: true, revision: 0 }),
    { closed: true, revision: 1 },
  );
  await assert.rejects(
    closed.setting('dm-settings', { closed: false, revision: 0 }),
    { status: 409 },
  );
  assert.equal((await profiles.page(closed.profile.handle)).acceptsDms, false);

  for (const person of [stranger, early]) {
    assert.deepEqual(await person.setting('dm-reach', { target }), {
      allowed: false,
    });
    for (const operation of ['open', 'request'])
      await assert.rejects(person.dm(operation, { peer: target }), refused);
    await assert.rejects(person.dm('directory', { peer: target, after: 0 }), {
      status: 403,
    });
  }
  const waiting = socialPage(await early.dm('list', { after: null })).items[0];
  assert.equal(waiting?.canSend, false);

  assert.deepEqual(await friend.setting('dm-reach', { target }), {
    allowed: true,
  });
  assert.equal(
    socialRelation(await friend.dm('open', { peer: target })).canSend,
    true,
  );
  assert.equal(
    socialPage(await friend.dm('list', { after: null })).items[0]?.canSend,
    true,
  );

  // Writing first opens the conversation for the other side too.
  assert.equal(
    socialRelation(await closed.dm('open', { peer: stranger.profile.id }))
      .canSend,
    true,
  );
  await message(target, stranger.profile.id);
  assert.equal(
    socialRelation(await stranger.dm('open', { peer: target })).canSend,
    true,
  );
  await closed.setting('dm-settings', { closed: false, revision: 1 });
  assert.equal(
    socialRelation(await early.dm('open', { peer: target })).canSend,
    true,
  );
});
