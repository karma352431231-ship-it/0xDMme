import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { AccountService } from '../../src/server/account/index.ts';
import { CommunityService } from '../../src/server/communities/index.ts';
import { Database } from '../../src/server/database/index.ts';
import { DeviceService } from '../../src/server/devices/index.ts';
import { PublicProfileService } from '../../src/server/public-profile/index.ts';
import { readWebConfiguration } from '../../src/server/web-configuration/index.ts';
import { encode } from '../../src/shared/account/index.ts';
import {
  communityStickerPack,
  communityStickerPacks,
} from '../../src/shared/community-stickers/index.ts';
import { communityState } from '../../src/shared/communities/index.ts';
import { sign } from '../../src/shared/devices/index.ts';
import { publicProfileBody } from '../../src/shared/public-profile/index.ts';
import { createCommunityAccount } from './community-fixture.ts';

await test('community sticker pack: managers edit it and followers add it', async (t) => {
  const config = readWebConfiguration(process.env);
  if (!new URL(config.databaseUrl).pathname.startsWith('/hash_talk_test'))
    throw new Error('A dedicated test database is required.');
  const db = new Database(config.databaseUrl),
    inspector = new pg.Client({ connectionString: config.databaseUrl });
  await db.migrate();
  await inspector.connect();
  const devices = new DeviceService(db.devices),
    profiles = new PublicProfileService(db.publicProfiles, db.devices),
    communities = new CommunityService(db.communities, db.devices),
    accounts: string[] = [],
    community = crypto.randomUUID(),
    owners: string[] = [];
  t.after(async () => {
    await inspector.query('DELETE FROM hash_talk.communities WHERE id=$1', [
      community,
    ]);
    await inspector.query(
      'DELETE FROM hash_talk.public_moderation WHERE owner=ANY($1::uuid[])',
      [owners],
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
  });
  const member = async () => {
    const person = await createCommunityAccount({
      account: new AccountService({
        store: db.authentication,
        origin: 'http://127.0.0.1',
      }),
      devices,
      profiles,
      communities,
      accounts,
      addresses: [],
    });
    const profile = await person.publicIdentity(
      `st_${crypto.randomUUID().slice(0, 8)}`,
    );
    owners.push(profile.id);
    const { session } = person.login;
    return {
      profile,
      operate: person.operate,
      pack: async (operation: string, data: Record<string, unknown> = {}) =>
        communityStickerPack(
          await person.operate(operation, { id: community, ...data }),
        ),
      panel: async () =>
        communityStickerPacks(await person.operate('sticker-panel', {})),
      async upload(icon: string): Promise<string> {
        const file = await readFile(
          new URL(`../../src/client/app/${icon}.png`, import.meta.url),
        );
        const body = {
          directory: person.directory,
          payload: {
            file: { type: 'image/png', bytes: encode(new Uint8Array(file)) },
          },
        };
        const saved = await profiles.operate('sticker-upload', session, {
          ...body,
          signature: await sign(
            person.identity.signing,
            publicProfileBody(
              session.accountId,
              session.deviceId,
              'sticker-upload',
              body,
            ),
          ),
        });
        return (saved as { id: string }).id;
      },
    };
  };
  const [owner, moderator, fan] = await Promise.all([
    member(),
    member(),
    member(),
  ]);
  const made = communityState(
    await owner.operate('create', {
      id: community,
      classification: { nsfw: false, topics: ['meme'] },
      meta: {
        name: `Stickers ${community.slice(0, 8)}`,
        description: '',
        rules: '',
      },
    }),
  );
  await moderator.operate('follow', { id: community, following: true });
  await owner.operate('role', {
    id: community,
    revision: made.community.revision,
    target: moderator.profile.id,
    moderator: true,
  });
  // Reviewed before moderation pauses: this one waits, the next is released.
  const waiting = await owner.upload('icon-512');
  db.publicModeration.pauseAutomaticModeration();
  const first = await owner.upload('icon-192'),
    second = await moderator.upload('icon-192'),
    foreign = await fan.upload('icon-192');

  await t.test('only managers change it, with their own stickers', async () => {
    for (const operation of ['sticker-include', 'sticker-exclude'])
      await assert.rejects(fan.pack(operation, { sticker: foreign }), {
        status: 403,
      });
    await assert.rejects(owner.pack('sticker-include', { sticker: foreign }), {
      status: 404,
    });
    await owner.pack('sticker-include', { sticker: first });
    await owner.pack('sticker-include', { sticker: first });
    await moderator.pack('sticker-include', { sticker: second });
    const managed = await owner.pack('sticker-include', { sticker: waiting });
    assert.deepEqual(managed.stickers, [first, second]);
    assert.deepEqual(managed.waiting, [waiting]);
    assert.deepEqual((await fan.pack('sticker-pack')).waiting, []);
  });
  await t.test('following allows adding, and unfollowing ends it', async () => {
    await assert.rejects(fan.pack('sticker-add', { added: true }), {
      status: 403,
    });
    await fan.operate('follow', { id: community, following: true });
    assert.deepEqual(await fan.panel(), []);
    await fan.pack('sticker-add', { added: true });
    const added = await fan.pack('sticker-add', { added: true });
    assert.equal(added.added, true);
    assert.deepEqual((await fan.panel())[0]?.stickers, [first, second]);
    await fan.operate('follow', { id: community, following: false });
    assert.deepEqual(await fan.panel(), []);
    await fan.operate('follow', { id: community, following: true });
    assert.equal((await fan.pack('sticker-pack')).added, false);
  });
  await t.test('a moderator removes any sticker', async () => {
    const left = await moderator.pack('sticker-exclude', { sticker: first });
    assert.deepEqual(left.stickers, [second]);
    assert.equal((await moderator.panel())[0]?.manages, true);
  });
  await t.test('a pack stops at 30 stickers', async () => {
    await inspector.query(
      `WITH made AS (INSERT INTO hash_talk.public_stickers(id,owner,width,height)
         SELECT gen_random_uuid(),$2,1,1 FROM generate_series(1,28) RETURNING id)
       INSERT INTO hash_talk.community_stickers(community_id,sticker) SELECT $1,id FROM made`,
      [community, owner.profile.id],
    );
    await assert.rejects(owner.pack('sticker-include', { sticker: first }), {
      status: 409,
    });
  });
});
