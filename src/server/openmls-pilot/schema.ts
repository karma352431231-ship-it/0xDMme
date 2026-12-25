import { ephemeralLinkSchema } from './ephemeral-link-schema.ts';
import { protectedHandlePackageSchema } from './handle-package-schema.ts';
import { protectedHandleIdentitySchema } from './handle-identity-schema.ts';
import { protectedControlQuotaSchema } from './control-quota-schema.ts';
import { protectedDirectQuotaSchema } from './direct-quota-schema.ts';
import type { Pool } from 'pg';
import { createPilotSchema } from './store.ts';
import { protectedGroupTreeSchema } from './group-tree-schema.ts';
import { groupArchiveSchema } from './group-archive-schema.ts';
import { groupHistorySchema } from './group-history-schema.ts';
import { groupContentCleanupSchema } from './group-content-cleanup-schema.ts';
import { groupIndexSchema } from './group-index-schema.ts';
import { devicePackageSchema } from './device-package-schema.ts';
import { groupMembershipSchema } from './group-membership-schema.ts';

const migrations = [
  {
    version: 1,
    sql: `
      ALTER TABLE openmls_pilot.accounts ADD COLUMN recovery_proof jsonb;
      ALTER TABLE openmls_pilot.attempts ADD COLUMN directory text;
      ALTER TABLE openmls_pilot.protected_deliveries
        ADD COLUMN sequence bigint GENERATED ALWAYS AS IDENTITY,
        ADD COLUMN accepted_at timestamptz NOT NULL DEFAULT now();
      CREATE INDEX protected_thread_order ON openmls_pilot.protected_deliveries
        (sender, recipient, sequence DESC);
    `,
  },
  {
    version: 2,
    sql: `
      ALTER TABLE openmls_pilot.protected_deliveries ADD COLUMN deletion jsonb;
    `,
  },
  {
    version: 3,
    sql: `
      CREATE TABLE openmls_pilot.group_stages (
        id text PRIMARY KEY,
        group_id uuid NOT NULL REFERENCES hash_talk.groups(id) ON DELETE CASCADE,
        sequence bigint NOT NULL CHECK (sequence > 0),
        epoch integer NOT NULL CHECK (epoch > 0),
        ready boolean NOT NULL DEFAULT false,
        bytes bigint NOT NULL CHECK (bytes > 0),
        proof jsonb NOT NULL,
        UNIQUE (group_id, sequence)
      );
      CREATE TABLE openmls_pilot.group_stage_parts (
        stage text NOT NULL REFERENCES openmls_pilot.group_stages(id) ON DELETE CASCADE,
        name text NOT NULL CHECK (name IN ('commit', 'welcome')),
        position smallint NOT NULL CHECK (position BETWEEN 0 AND 255),
        payload bytea NOT NULL CHECK (octet_length(payload) BETWEEN 1 AND 262144),
        PRIMARY KEY (stage, name, position)
      );
    `,
  },
  { version: 4, sql: protectedGroupTreeSchema },
  { version: 5, sql: groupArchiveSchema },
  { version: 6, sql: groupHistorySchema },
  { version: 7, sql: groupContentCleanupSchema },
  { version: 8, sql: groupMembershipSchema },
  {
    version: 9,
    sql: `
      ALTER TABLE openmls_pilot.group_stages ADD COLUMN live_ready boolean NOT NULL DEFAULT false;
      ALTER TABLE openmls_pilot.group_history_copies ADD COLUMN live_hash text UNIQUE;
    `,
  },
  { version: 10, sql: devicePackageSchema },
  { version: 11, sql: groupIndexSchema },
  {
    version: 12,
    sql: `CREATE INDEX protected_relation_target ON openmls_pilot.protected_deliveries ((copy->'manifest'->'relation'->>'id'), sequence DESC) WHERE copy->'manifest' ? 'relation';`,
  },
  {
    version: 13,
    sql: `
      LOCK TABLE hash_talk.message_packets IN SHARE ROW EXCLUSIVE MODE;
      SELECT setval(pg_get_serial_sequence('hash_talk.message_packets','sequence'), GREATEST(nextval(pg_get_serial_sequence('hash_talk.message_packets','sequence')),coalesce((SELECT max(sequence) FROM openmls_pilot.protected_deliveries),0)));
      ALTER TABLE openmls_pilot.protected_deliveries ALTER COLUMN sequence DROP IDENTITY;
      ALTER TABLE openmls_pilot.protected_deliveries ALTER COLUMN sequence SET DEFAULT nextval('hash_talk.message_packets_sequence_seq');
      ALTER TABLE openmls_pilot.protected_deliveries ADD COLUMN read_locally boolean NOT NULL DEFAULT false, ADD COLUMN read_epoch integer;
    `,
  },
  {
    version: 14,
    sql: `ALTER TABLE hash_talk.status_recipients DROP CONSTRAINT status_recipients_envelope_check, DROP CONSTRAINT status_recipients_charge_check;
      ALTER TABLE hash_talk.status_recipients ADD CONSTRAINT status_recipients_versioned_envelope CHECK (
        charge>=512 AND (CASE WHEN envelope->>'version'='2' THEN octet_length(envelope::text)<=131072 AND charge<=131584 ELSE octet_length(envelope::text)<=16384 AND charge<=32768 END));`,
  },
  { version: 15, sql: protectedDirectQuotaSchema },
  { version: 16, sql: protectedControlQuotaSchema },
  { version: 17, sql: protectedHandleIdentitySchema },
  { version: 18, sql: protectedHandlePackageSchema },
  {
    version: 19,
    sql: `ALTER TABLE openmls_pilot.protected_deliveries ADD COLUMN kind text NOT NULL DEFAULT 'text' CHECK(kind IN ('text','attachment','profile')); UPDATE openmls_pilot.protected_deliveries SET kind='attachment' WHERE copy ? 'media'; CREATE INDEX protected_private_profile ON openmls_pilot.protected_deliveries (sender,recipient,sequence DESC) WHERE kind='profile';`,
  },
  {
    version: 20,
    sql: `ALTER TABLE openmls_pilot.protected_grants ADD COLUMN link_proof jsonb;`,
  },
  {
    version: 21,
    sql: `CREATE TABLE openmls_pilot.group_link_grants (archive uuid NOT NULL REFERENCES openmls_pilot.group_archive_epochs(id) ON DELETE CASCADE,account_id uuid NOT NULL,device_id uuid NOT NULL,record jsonb NOT NULL,PRIMARY KEY(archive,account_id,device_id)); CREATE INDEX group_link_target ON openmls_pilot.group_link_grants(account_id,device_id,archive); CREATE INDEX group_history_archive_ready ON openmls_pilot.group_history_copies(archive_id) WHERE ready AND archive_id IS NOT NULL;`,
  },
  {
    version: 22,
    sql: `CREATE TABLE openmls_pilot.handle_link_grants (message_id uuid NOT NULL REFERENCES hash_talk.social_messages(id) ON DELETE CASCADE,profile_id uuid NOT NULL,device_id uuid NOT NULL,record jsonb NOT NULL,PRIMARY KEY(message_id,profile_id,device_id)); CREATE INDEX handle_link_target ON openmls_pilot.handle_link_grants(profile_id,device_id,message_id); CREATE FUNCTION openmls_pilot.remove_collected_handle_grants() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.body IS NULL OR NEW.body->>'kind'='deleted' THEN DELETE FROM openmls_pilot.handle_link_grants WHERE message_id=NEW.id; END IF; RETURN NEW; END; $$; CREATE TRIGGER remove_protected_handle_grants AFTER UPDATE OF body ON hash_talk.social_messages FOR EACH ROW WHEN(OLD.body->>'version'='2') EXECUTE FUNCTION openmls_pilot.remove_collected_handle_grants();`,
  },
  { version: 23, sql: ephemeralLinkSchema },
  {
    version: 24,
    // A device that becomes ready needs another archive for the same audience.
    sql: `ALTER TABLE openmls_pilot.group_archive_epochs DROP CONSTRAINT group_archive_epochs_group_id_cut_key;
      CREATE INDEX group_archive_audience ON openmls_pilot.group_archive_epochs (group_id, cut);`,
  },
  {
    version: 25,
    // A device without its own grant also delivers: it opens the account's copy.
    sql: `ALTER TABLE openmls_pilot.protected_deliveries ADD COLUMN recipient_received boolean NOT NULL DEFAULT false;
      UPDATE openmls_pilot.protected_deliveries m SET recipient_received=true
      WHERE EXISTS (SELECT 1 FROM openmls_pilot.protected_grants g WHERE g.message_id=m.id AND g.account_id=m.recipient AND g.received);`,
  },
] as const;

/** This schema belongs to the isolated pilot database. */
export async function migratePilotSchema(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext('0xDMme experimental OpenMLS schema'))",
    );
    const schema = await client.query<{ accounts: string | null }>(
      "SELECT to_regclass('openmls_pilot.accounts')::text AS accounts",
    );
    if (!schema.rows[0]?.accounts) await createPilotSchema(client);
    await client.query(`CREATE TABLE IF NOT EXISTS openmls_pilot.schema_versions (
      version integer PRIMARY KEY
    )`);
    for (const { version, sql } of migrations) {
      const applied = await client.query(
        `INSERT INTO openmls_pilot.schema_versions (version) VALUES ($1)
         ON CONFLICT DO NOTHING`,
        [version],
      );
      if (applied.rowCount) await client.query(sql);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
