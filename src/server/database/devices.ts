import type { ContentCapacity } from './content-capacity.ts';
import type pg from 'pg';
import { assertVaultQuota, assertContentCapacity } from './vault-quota.ts';
import { AccountError, base64 } from '../../shared/account/index.ts';
import { directoryEvent, recoveryWallets } from '../../shared/devices/index.ts';
import type {
  AccountSession,
  EncryptedProfile,
} from '../../shared/account/index.ts';
import type {
  DeviceIdentity,
  DirectoryEvent,
} from '../../shared/devices/index.ts';
import { withTemporaryAdmission } from '../temporary-admission/index.ts';
import { assertRegisteredWallets } from './account-wallets.ts';

export interface DirectoryRow {
  head: string;
  revision: number;
  event: unknown;
}
export interface DeviceLink {
  id: string;
  codeHash: string;
  device: DeviceIdentity;
  expiresAt: Date;
}
export class DeviceStore {
  private readonly pool: pg.Pool;
  private readonly contentCapacity: ContentCapacity;
  private readonly changes: import('./changes.ts').DatabaseChanges | undefined;
  constructor(
    pool: pg.Pool,
    contentCapacity: ContentCapacity,
    changes?: import('./changes.ts').DatabaseChanges,
  ) {
    this.pool = pool;
    this.contentCapacity = contentCapacity;
    this.changes = changes;
  }
  async current(accountId: string): Promise<DirectoryRow | null> {
    const result = await this.pool.query<DirectoryRow>(
      'SELECT head, revision, event FROM hash_talk.device_directories WHERE account_id=$1',
      [accountId],
    );
    return result.rows[0] ?? null;
  }
  /** Called under the caller's short, coordinated authorization transaction. */
  async lockDirectories(
    client: pg.PoolClient,
    accountIds: readonly string[],
  ): Promise<void> {
    await client.query(
      'SELECT id FROM hash_talk.accounts WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE',
      [[...new Set(accountIds)].sort()],
    );
  }

  async currentInTransaction(
    client: pg.PoolClient,
    accountId: string,
  ): Promise<DirectoryEvent> {
    const result = await client.query<{ event: unknown }>(
      'SELECT event FROM hash_talk.device_directories WHERE account_id=$1',
      [accountId],
    );
    const row = result.rows[0];
    if (!row) throw new AccountError(403, 'Device directory missing.');
    return directoryEvent(row.event);
  }
  async page(accountId: string, after: number): Promise<unknown[]> {
    const result = await this.pool.query<{ event: unknown }>(
      'SELECT event FROM hash_talk.device_events WHERE account_id=$1 AND revision>$2 ORDER BY revision LIMIT 8',
      [accountId, after],
    );
    return result.rows.map((row) => row.event);
  }
  /** Historical authority is read only after the coordinating operation establishes its ACL. */
  async revisionInTransaction(
    client: pg.PoolClient,
    accountId: string,
    revision: number,
  ): Promise<DirectoryEvent> {
    const result = await client.query<{ event: unknown }>(
      'SELECT event FROM hash_talk.device_events WHERE account_id=$1 AND revision=$2',
      [accountId, revision],
    );
    const row = result.rows[0];
    if (!row) throw new AccountError(403, 'Historical authority unavailable.');
    return directoryEvent(row.event);
  }

  /** The signed transition that gave this device its authority. */
  async firstAuthorizationInTransaction(
    client: pg.PoolClient,
    accountId: string,
    deviceId: string,
  ): Promise<DirectoryEvent | null> {
    const { rows } = await client.query<{ event: unknown }>(
      `SELECT event FROM hash_talk.device_events
       WHERE account_id = $1
         AND event->'devices' @> jsonb_build_array(jsonb_build_object('id', $2::text))
       ORDER BY revision LIMIT 1`,
      [accountId, deviceId],
    );
    return rows[0] ? directoryEvent(rows[0].event) : null;
  }
  /** The coordinating caller authorizes these accounts before this bounded public-key read. */
  async historyBatch(
    client: pg.PoolClient,
    requests: { accountId: string; after: number }[],
  ): Promise<
    {
      accountId: string;
      head: string;
      revision: number;
      events: DirectoryEvent[];
    }[]
  > {
    if (requests.length > 16)
      throw new AccountError(413, 'Directory batch exceeds the limit.');
    const rows = await client.query<{
      account_id: string;
      head: string;
      revision: number;
      events: unknown[];
    }>(
      `SELECT r.account_id,d.head,d.revision,coalesce(h.events,'[]'::jsonb) AS events FROM jsonb_to_recordset($1::jsonb) AS r(account_id uuid,after integer) JOIN hash_talk.device_directories d ON d.account_id=r.account_id LEFT JOIN LATERAL (SELECT jsonb_agg(p.event ORDER BY p.revision) AS events FROM (SELECT event,revision FROM hash_talk.device_events WHERE account_id=r.account_id AND revision>r.after ORDER BY revision LIMIT 8) p) h ON true ORDER BY r.account_id`,
      [
        JSON.stringify(
          requests.map((r) => ({ account_id: r.accountId, after: r.after })),
        ),
      ],
    );
    if (rows.rows.length !== requests.length)
      throw new AccountError(403, 'Participant directory unavailable.');
    return rows.rows.map((row) => ({
      accountId: row.account_id,
      head: row.head,
      revision: row.revision,
      events: row.events.map(directoryEvent),
    }));
  }
  async link(accountId: string, id: string): Promise<DeviceLink> {
    const result = await this.pool.query<DeviceLink>(
      'SELECT id, code_hash AS "codeHash", device, expires_at AS "expiresAt" FROM hash_talk.device_links WHERE account_id=$1 AND id=$2 AND expires_at>now() AND NOT cancelled',
      [accountId, id],
    );
    const row = result.rows[0];
    if (!row)
      throw new AccountError(409, 'Code expired, cancelled or already used.');
    return row;
  }
  private async transaction<T>(
    operation: (client: pg.PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await operation(client);
      await client.query('COMMIT');
      return result;
    } catch (error: unknown) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
  private async lock(
    client: pg.PoolClient,
    session: AccountSession,
    scope: 'device' | 'wallet' = 'device',
  ): Promise<void> {
    await client.query(
      'SELECT id FROM hash_talk.accounts WHERE id=$1 FOR UPDATE',
      [session.accountId],
    );
    const valid = await client.query(
      "SELECT token_hash FROM hash_talk.login_sessions WHERE account_id=$1 AND device_id=$2 AND csrf=$3 AND expires_at>now() AND ($4 <> 'wallet' OR wallet_confirmed)",
      [session.accountId, session.deviceId, session.csrf, scope],
    );
    if (!valid.rowCount)
      throw new AccountError(401, 'Session ended or expired.');
  }
  async assertEnrollmentSource(
    session: AccountSession,
    head: string,
  ): Promise<void> {
    await this.transaction(async (client) => {
      await this.lock(client, session);
      const current = await client.query(
        `SELECT d.account_id FROM hash_talk.device_directories d JOIN hash_talk.login_sessions s ON s.account_id=d.account_id
        WHERE d.account_id=$1 AND d.head=$4 AND s.device_id=$2 AND s.csrf=$3 AND s.wallet_confirmed AND s.expires_at>now()
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(d.event->'devices') device WHERE device->>'id'=$2::text)`,
        [session.accountId, session.deviceId, session.csrf, head],
      );
      if (!current.rowCount)
        throw new AccountError(
          403,
          'Wallet confirmation or device authorization missing.',
        );
    });
  }
  async createLink(session: AccountSession, link: DeviceLink): Promise<void> {
    await withTemporaryAdmission(
      'Too many linking requests. Please wait.',
      () =>
        this.transaction(async (client) => {
          await this.lock(client, session);
          const reused = await client.query(
            'SELECT id FROM hash_talk.device_links WHERE id=$1',
            [link.id],
          );
          if (reused.rowCount)
            throw new AccountError(
              409,
              'Code already used. Create a new request.',
            );
          await client.query(
            `WITH expired AS MATERIALIZED (SELECT id FROM hash_talk.device_links
            WHERE expires_at<=now() ORDER BY expires_at LIMIT 64 FOR UPDATE SKIP LOCKED)
          DELETE FROM hash_talk.device_links target USING expired WHERE target.id=expired.id`,
          );
          const existing = await client.query(
            'SELECT account_id FROM hash_talk.device_directories WHERE account_id=$1',
            [session.accountId],
          );
          if (!existing.rowCount)
            throw new AccountError(
              409,
              'Configure recovery on an authorized device first.',
            );
          await client.query(
            'UPDATE hash_talk.device_links SET cancelled=true WHERE account_id=$1 AND device_id=$2 AND NOT cancelled',
            [session.accountId, session.deviceId],
          );
          const inserted = await client.query(
            `INSERT INTO hash_talk.device_links (id,account_id,device_id,code_hash,device,expires_at) VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT DO NOTHING RETURNING id`,
            [
              link.id,
              session.accountId,
              session.deviceId,
              link.codeHash,
              link.device,
              link.expiresAt,
            ],
          );
          if (!inserted.rowCount)
            throw new AccountError(
              409,
              'Code already used. Create a new request.',
            );
        }),
    );
  }
  async cancelLink(session: AccountSession, id: string): Promise<void> {
    await this.pool.query(
      'UPDATE hash_talk.device_links SET cancelled=true WHERE id=$1 AND account_id=$2 AND device_id=$3 AND NOT cancelled',
      [id, session.accountId, session.deviceId],
    );
  }
  private async updateProfile(
    client: pg.PoolClient,
    accountId: string,
    profile: EncryptedProfile | null,
  ): Promise<void> {
    if (!profile) {
      const current = await client.query<{ revision: number }>(
        'SELECT profile_revision AS revision FROM hash_talk.accounts WHERE id=$1',
        [accountId],
      );
      if (current.rows[0]?.revision !== 0)
        throw new AccountError(
          409,
          'The existing profile must be preserved and encrypted with the new key.',
        );
      return;
    }
    const saved = await client.query(
      `UPDATE hash_talk.accounts SET profile_revision=$2, profile_iv=$3, profile_ciphertext=$4 WHERE id=$1 AND profile_revision=$2-1 RETURNING id`,
      [
        accountId,
        profile.revision,
        Buffer.from(base64(profile.iv, 12)),
        Buffer.from(base64(profile.ciphertext, 3_065_536)),
      ],
    );
    if (!saved.rowCount)
      throw new AccountError(
        409,
        'Profile changed in another tab. Refresh before continuing.',
      );
  }
  async commit(input: {
    session: AccountSession;
    event: DirectoryEvent;
    head: string;
    profile: EncryptedProfile | null;
  }): Promise<void> {
    const { session, event, head, profile } = input;
    await this.transaction(async (client) => {
      await this.lock(client, session, 'wallet');
      const current = await client.query<DirectoryRow>(
        'SELECT head,revision,event FROM hash_talk.device_directories WHERE account_id=$1',
        [session.accountId],
      );
      if ((current.rows[0]?.head ?? null) !== event.previous)
        throw new AccountError(
          409,
          'Directory changed on another device. Refresh and confirm again.',
        );
      if (event.linkId)
        await this.consumeLink(client, session.accountId, event);
      await this.applyKind(client, session.accountId, event, profile);
      await client.query(
        'INSERT INTO hash_talk.device_events (account_id,revision,event) VALUES ($1,$2,$3)',
        [session.accountId, event.revision, event],
      );
      await client.query(
        `INSERT INTO hash_talk.device_directories (account_id,revision,head,event) VALUES ($1,$2,$3,$4) ON CONFLICT (account_id) DO UPDATE SET revision=excluded.revision,head=excluded.head,event=excluded.event`,
        [session.accountId, event.revision, head, event],
      );
      if (event.revoked.length) {
        await client.query(
          'DELETE FROM hash_talk.login_sessions WHERE account_id=$1 AND device_id=ANY($2::uuid[])',
          [session.accountId, event.revoked],
        );
        await client.query(
          'DELETE FROM hash_talk.device_links WHERE account_id=$1 AND device_id=ANY($2::uuid[])',
          [session.accountId, event.revoked],
        );
      }
      await assertVaultQuota(client, session.accountId);
      if (profile) await assertContentCapacity(client, this.contentCapacity);
    });
    this.changes?.committed([session.accountId], {
      authorization: true,
      revoked: event.revoked,
    });
  }
  /** What a change does beyond replacing the directory head. Linking and
   * resealing carry no profile and must not clear the saved one. */
  private async applyKind(
    client: pg.PoolClient,
    accountId: string,
    event: DirectoryEvent,
    profile: EncryptedProfile | null,
  ): Promise<void> {
    if (event.kind === 'link') return;
    if (event.kind === 'reseal' || event.kind === 'reroot')
      await assertRegisteredWallets(
        client,
        accountId,
        recoveryWallets(event).filter(
          (wallet) =>
            wallet.ecosystem !== event.root.wallet?.ecosystem ||
            wallet.address !== event.root.wallet.address,
        ),
      );
    if (event.kind !== 'reseal')
      await this.updateProfile(client, accountId, profile);
  }
  private async consumeLink(
    client: pg.PoolClient,
    accountId: string,
    event: DirectoryEvent,
  ): Promise<void> {
    const consumed = await client.query<{ device: DeviceIdentity }>(
      'UPDATE hash_talk.device_links SET cancelled=true WHERE id=$1 AND account_id=$2 AND expires_at>now() AND NOT cancelled RETURNING device',
      [event.linkId, accountId],
    );
    const target = consumed.rows[0]?.device;
    if (
      !target ||
      !event.devices.some(
        (device) =>
          device.id === target.id &&
          device.signing === target.signing &&
          device.wrapping === target.wrapping &&
          device.name === target.name,
      )
    )
      throw new AccountError(
        409,
        'Code expired, reused or device does not match.',
      );
  }
  async saveProfile(
    session: AccountSession,
    head: string,
    profile: EncryptedProfile,
  ): Promise<void> {
    await this.transaction(async (client) => {
      await this.lock(client, session);
      const current = await client.query<{ head: string }>(
        'SELECT head FROM hash_talk.device_directories WHERE account_id=$1',
        [session.accountId],
      );
      if (current.rows[0]?.head !== head)
        throw new AccountError(409, 'Devices changed. Refresh before saving.');
      await this.updateProfile(client, session.accountId, profile);
      await assertVaultQuota(client, session.accountId);
      await assertContentCapacity(client, this.contentCapacity);
    });
  }
}
