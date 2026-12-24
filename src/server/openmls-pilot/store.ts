import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { AccountError } from '../../shared/account/index.ts';
import type { AccountSession } from '../../shared/account/index.ts';
import type {
  CapsuleReference,
  EnrollmentBody,
  DirectScope,
} from '../../shared/openmls-pilot/index.ts';
import type { ArchiveAccess } from '../../shared/openmls-pilot/archive-access.ts';
import type { PilotDeviceIdentity } from '../../shared/openmls-pilot/device-binding.ts';
import type { PilotDeviceBinding } from '../../shared/openmls-pilot/device-binding.ts';

export interface StoredCapsule {
  reference: CapsuleReference;
  ciphertext: string;
}

export async function createPilotSchema(
  pool: Pick<Pool, 'query'>,
): Promise<void> {
  await pool.query(`
    CREATE SCHEMA openmls_pilot;
    CREATE TABLE openmls_pilot.accounts (
      account_id uuid PRIMARY KEY REFERENCES hash_talk.accounts (id),
      capsule jsonb NOT NULL
    );
    CREATE TABLE openmls_pilot.devices (
      account_id uuid NOT NULL REFERENCES openmls_pilot.accounts (account_id),
      device_id uuid NOT NULL,
      signing_key text NOT NULL,
      PRIMARY KEY (account_id, device_id)
    );
    CREATE TABLE openmls_pilot.device_bindings (
      account_id uuid NOT NULL,
      device_id uuid NOT NULL,
      record jsonb NOT NULL,
      PRIMARY KEY (account_id, device_id),
      FOREIGN KEY (account_id, device_id) REFERENCES openmls_pilot.devices (account_id, device_id)
    );
    CREATE TABLE openmls_pilot.archive_access (
      account_id uuid NOT NULL,
      device_id uuid NOT NULL,
      record jsonb NOT NULL,
      PRIMARY KEY (account_id, device_id),
      FOREIGN KEY (account_id, device_id) REFERENCES openmls_pilot.devices (account_id, device_id)
    );
    CREATE UNIQUE INDEX protected_archive_device_key
      ON openmls_pilot.archive_access ((record->'body'->>'archiveKey'));
    CREATE TABLE openmls_pilot.deliveries (
      id uuid PRIMARY KEY,
      sender uuid NOT NULL REFERENCES openmls_pilot.accounts (account_id),
      recipient uuid NOT NULL REFERENCES openmls_pilot.accounts (account_id),
      recipient_device uuid NOT NULL,
      hash text NOT NULL,
      packet jsonb NOT NULL,
      received boolean NOT NULL DEFAULT false
    );
    CREATE TABLE openmls_pilot.attempts (
      account_id uuid NOT NULL REFERENCES openmls_pilot.accounts (account_id),
      device_id uuid NOT NULL,
      challenge uuid NOT NULL,
      capsule_id uuid NOT NULL,
      expires_at timestamptz NOT NULL,
      PRIMARY KEY (account_id, device_id)
    );
    CREATE TABLE openmls_pilot.protected_deliveries (
      id uuid PRIMARY KEY,
      sender uuid NOT NULL REFERENCES openmls_pilot.accounts (account_id),
      recipient uuid NOT NULL REFERENCES openmls_pilot.accounts (account_id),
      hash text NOT NULL,
      live_message_hash text UNIQUE,
      copy jsonb NOT NULL
    );
    CREATE TABLE openmls_pilot.protected_grants (
      message_id uuid NOT NULL REFERENCES openmls_pilot.protected_deliveries (id),
      account_id uuid NOT NULL,
      device_id uuid NOT NULL,
      envelope text NOT NULL,
      received boolean NOT NULL DEFAULT false,
      sequence bigint GENERATED ALWAYS AS IDENTITY,
      PRIMARY KEY (message_id, account_id, device_id),
      FOREIGN KEY (account_id, device_id) REFERENCES openmls_pilot.archive_access (account_id, device_id)
    );
    CREATE INDEX protected_pending_grants ON openmls_pilot.protected_grants
      (account_id, device_id, sequence) WHERE NOT received;
    CREATE TABLE openmls_pilot.used_key_packages (
      hash text PRIMARY KEY,
      message_id uuid NOT NULL REFERENCES openmls_pilot.protected_deliveries (id)
    );
  `);
}

export class PilotStore {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async provision(input: {
    session: AccountSession;
    capsule: StoredCapsule;
    signingKey: string;
  }): Promise<void> {
    const { session, capsule, signingKey } = input;
    if (capsule.reference.accountId !== session.accountId)
      throw new Error('Synthetic account mismatch.');
    await this.pool.query(
      `
      WITH enrolled AS (
        INSERT INTO openmls_pilot.accounts (account_id, capsule) VALUES ($1, $2) RETURNING account_id
      )
      INSERT INTO openmls_pilot.devices (account_id, device_id, signing_key)
      SELECT account_id, $3, $4 FROM enrolled
    `,
      [session.accountId, capsule, session.deviceId, signingKey],
    );
  }

  async deviceKey(session: AccountSession): Promise<string> {
    const result = await this.pool.query<{ signing_key: string }>(
      `
      SELECT signing_key FROM openmls_pilot.devices WHERE account_id = $1 AND device_id = $2
    `,
      [session.accountId, session.deviceId],
    );
    if (!result.rows[0])
      throw new AccountError(403, 'Experimental device is unauthorized.');
    return result.rows[0].signing_key;
  }

  async assertDeliveryDevices(
    client: PoolClient,
    scope: DirectScope,
    senderKey: string,
  ): Promise<void> {
    const result = await client.query(
      `
      SELECT 1 FROM openmls_pilot.devices AS sender CROSS JOIN openmls_pilot.devices AS recipient
      WHERE sender.account_id = $1 AND sender.device_id = $2 AND sender.signing_key = $5
        AND recipient.account_id = $3 AND recipient.device_id = $4
    `,
      [
        scope.senderAccount,
        scope.senderDevice,
        scope.recipientAccount,
        scope.recipientDevice,
        senderKey,
      ],
    );
    if (!result.rowCount)
      throw new AccountError(
        403,
        'Experimental delivery devices are unauthorized.',
      );
  }

  async hasDeviceInTransaction(
    client: PoolClient,
    accountId: string,
    deviceId: string,
  ): Promise<boolean> {
    const result = await client.query(
      'SELECT 1 FROM openmls_pilot.devices WHERE account_id = $1 AND device_id = $2',
      [accountId, deviceId],
    );
    return result.rows.length > 0;
  }

  async bindDevice(
    client: PoolClient,
    binding: PilotDeviceBinding,
  ): Promise<boolean> {
    const { accountId, deviceId } = binding.body;
    const created = await this.assertBoundSigningKey(client, binding.body);
    const result = await client.query(
      `INSERT INTO openmls_pilot.device_bindings (account_id, device_id, record)
       VALUES ($1, $2, $3)
       ON CONFLICT (account_id, device_id) DO UPDATE SET record = excluded.record
       WHERE openmls_pilot.device_bindings.record IS DISTINCT FROM excluded.record`,
      [accountId, deviceId, binding],
    );
    return created || !!result.rowCount;
  }

  async bindArchive(
    client: PoolClient,
    access: ArchiveAccess,
  ): Promise<boolean> {
    const { accountId, deviceId, archiveKey } = access.body;
    const created = await this.assertBoundSigningKey(client, access.body);
    const result = await client.query(
      `INSERT INTO openmls_pilot.archive_access (account_id, device_id, record)
       VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
      [accountId, deviceId, access],
    );
    const current = await client.query<{ record: ArchiveAccess }>(
      'SELECT record FROM openmls_pilot.archive_access WHERE account_id = $1 AND device_id = $2',
      [accountId, deviceId],
    );
    if (current.rows[0]?.record.body.archiveKey !== archiveKey)
      throw new AccountError(409, 'Experimental archive key is already bound.');
    return created || !!result.rowCount;
  }

  private async assertBoundSigningKey(
    client: PoolClient,
    { accountId, deviceId, signingKey }: PilotDeviceIdentity,
  ): Promise<boolean> {
    const inserted = await client.query(
      `INSERT INTO openmls_pilot.devices (account_id, device_id, signing_key)
       SELECT account_id, $2, $3 FROM openmls_pilot.accounts WHERE account_id = $1
       ON CONFLICT (account_id, device_id) DO NOTHING`,
      [accountId, deviceId, signingKey],
    );
    const current = await client.query<{ signing_key: string }>(
      'SELECT signing_key FROM openmls_pilot.devices WHERE account_id = $1 AND device_id = $2',
      [accountId, deviceId],
    );
    if (current.rows[0]?.signing_key !== signingKey)
      throw new AccountError(
        409,
        'Experimental device already has a different signing key or no recovery capsule.',
      );
    return !!inserted.rowCount;
  }

  async capsule(
    accountId: string,
    reader: Pick<Pool, 'query'> = this.pool,
  ): Promise<StoredCapsule> {
    const result = await reader.query<{ capsule: StoredCapsule }>(
      `
      SELECT capsule FROM openmls_pilot.accounts WHERE account_id = $1
    `,
      [accountId],
    );
    if (!result.rows[0])
      throw new AccountError(404, 'Experimental recovery is unavailable.');
    return result.rows[0].capsule;
  }

  async startRecovery(
    client: PoolClient,
    session: AccountSession,
    directory: string,
  ): Promise<{ capsule: StoredCapsule; challenge: string }> {
    const capsule = await this.capsule(session.accountId, client);
    const challenge = randomUUID();
    await client.query(
      `
      INSERT INTO openmls_pilot.attempts (account_id, device_id, challenge, capsule_id, directory, expires_at)
      VALUES ($1, $2, $3, $4, $5, now() + interval '5 minutes')
      ON CONFLICT (account_id, device_id) DO UPDATE SET
        challenge = excluded.challenge, capsule_id = excluded.capsule_id,
        directory = excluded.directory, expires_at = excluded.expires_at
    `,
      [
        session.accountId,
        session.deviceId,
        challenge,
        capsule.reference.id,
        directory,
      ],
    );
    return { capsule, challenge };
  }

  async enroll(
    client: PoolClient,
    body: EnrollmentBody,
    directory: string,
  ): Promise<void> {
    const result = await client.query(
      `
      WITH current_capsule AS (
        SELECT account_id FROM openmls_pilot.accounts
        WHERE account_id = $1 AND capsule->'reference'->>'id' = $3::uuid::text
        FOR UPDATE
      ), authorized AS (
        DELETE FROM openmls_pilot.attempts AS attempt
        USING current_capsule AS account
        WHERE account.account_id = attempt.account_id AND attempt.account_id = $1
          AND attempt.capsule_id = $3
          AND attempt.directory = $6
          AND attempt.device_id = $2 AND attempt.challenge = $4 AND attempt.expires_at > now()
        RETURNING attempt.account_id, attempt.device_id
      ), registered AS (
        INSERT INTO openmls_pilot.devices (account_id, device_id, signing_key)
        SELECT account_id, device_id, $5 FROM authorized
        ON CONFLICT (account_id, device_id) DO NOTHING
        RETURNING device_id
      )
      SELECT device_id FROM registered
      UNION ALL
      SELECT device.device_id FROM openmls_pilot.devices AS device
      JOIN authorized USING (account_id, device_id)
      WHERE device.signing_key = $5
    `,
      [
        body.accountId,
        body.deviceId,
        body.capsuleId,
        body.challenge,
        body.deviceKey,
        directory,
      ],
    );
    if (!result.rowCount)
      throw new AccountError(
        409,
        'Experimental recovery attempt is no longer current.',
      );
  }
}
