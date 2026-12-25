import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import pg from 'pg';
import { Database } from '../../src/server/database/index.ts';
import { readWebConfiguration } from '../../src/server/web-configuration/index.ts';
import {
  assertGroupReconciled,
  groupQuotaPredecessor,
  seedGroupQuota,
} from '../fixtures/group-quota-database.ts';
import { historicalMigrations } from '../fixtures/historical-migrations.ts';
import { seedPersonalQuota } from '../fixtures/personal-quota-database.ts';
import {
  enroll,
  protectedMessage,
  seedHistory,
  seedStages,
} from '../fixtures/protected-storage-database.ts';

async function migrateThrough(client: pg.Client, last: number) {
  await groupQuotaPredecessor(client, 93);
  const directory = new URL(
    '../../src/server/database/migrations/',
    import.meta.url,
  );
  await historicalMigrations(
    client,
    (await readdir(directory))
      .filter((name) => {
        const version = Number(name.slice(0, 3));
        return name.endsWith('.sql') && version > 93 && version <= last;
      })
      .sort(),
  );
}

/** Every table by digest. A restore deliberately drops the temporary metric
 * identifiers and records that gap, so those and the global bytes are checked
 * by the release review instead. */
async function contents(client: pg.Client) {
  const { rows } = await client.query<{ name: string }>(
    `SELECT tablename AS name FROM pg_tables WHERE schemaname='hash_talk'
     AND tablename NOT LIKE 'engagement\\_%' AND tablename NOT LIKE 'content_usage\\_%' ORDER BY 1`,
  );
  const result: Record<string, unknown> = {};
  for (const { name } of rows)
    result[name] = (
      await client.query(
        `SELECT count(*)::integer AS count,md5(coalesce(string_agg(t::text,'|' ORDER BY t::text),'')) AS digest FROM hash_talk.${name} t`,
      )
    ).rows[0];
  return result;
}

await test('protected message storage applies, backs up and restores without changing earlier data', async (t) => {
  const url = new URL(readWebConfiguration(process.env).databaseUrl);
  assert.ok(url.pathname.startsWith('/hash_talk_test'));
  const administrator = new pg.Client({ connectionString: url.href });
  await administrator.connect();
  const name = `hash_talk_test_protected_${crypto.randomUUID().replaceAll('-', '')}`;
  await administrator.query(`CREATE DATABASE "${name}" TEMPLATE template0`);
  url.pathname = `/${name}`;
  const client = new pg.Client({ connectionString: url.href });
  const work = await mkdtemp(join(tmpdir(), '0xdmme-protected-release-'));
  await client.connect();
  t.after(async () => {
    await client.end();
    await administrator.query(`DROP DATABASE "${name}"`);
    await administrator.end();
    await rm(work, { recursive: true });
  });
  const rehearse = (...step: string[]) => {
    const result = spawnSync(
      'python3',
      ['tests/fixtures/protected-messages-migration-review.py', ...step],
      {
        encoding: 'utf8',
        env: { ...process.env, HASH_TALK_DATABASE_URL: url.href },
      },
    );
    assert.equal(result.status, 0, result.stderr);
  };
  const migrate = async () => {
    const database = new Database(url.href);
    try {
      await database.migrate();
    } finally {
      await database.close();
    }
  };

  await migrateThrough(client, 117);
  const { accounts } = await seedPersonalQuota(client);
  const { first: group } = await seedGroupQuota(client);
  const before = await contents(client);

  await t.test('the reviewed step only adds empty tables', async () => {
    rehearse('predecessor');
    rehearse('backup', work);
    await migrate();
    rehearse('migrated');
    rehearse('empty');
    const after = await contents(client);
    for (const [table, digest] of Object.entries(before))
      if (table !== 'schema_migrations')
        assert.deepEqual(after[table], digest, table);
  });
  await t.test('an unopened release returns to the exact backup', async () => {
    rehearse('restore', work);
    assert.deepEqual(await contents(client), before);
    rehearse('predecessor');
    await migrate();
    rehearse('migrated');
  });
  await t.test('a later backup keeps the protected rows', async () => {
    const [sender, recipient] = accounts.map((accountId) => ({
      session: { accountId, deviceId: crypto.randomUUID() },
    }));
    assert.ok(sender && recipient);
    await enroll(client, [sender, recipient]);
    await protectedMessage(client, { sender, recipient });
    await seedStages(client, group);
    await seedHistory(client, group);
    const filled = await contents(client);
    const later = await mkdtemp(join(work, 'later-'));
    rehearse('backup', later);
    await client.query('DELETE FROM hash_talk.protected_grants');
    rehearse('restore', later);
    assert.deepEqual(await contents(client), filled);
    rehearse('migrated');
    // The restored triggers keep charging the next writes.
    await protectedMessage(client, { sender, recipient });
    await client.query(
      'DELETE FROM hash_talk.protected_group_history_copies WHERE NOT ready',
    );
    rehearse('migrated');
    await assertGroupReconciled(client);
  });
});
