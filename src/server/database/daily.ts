import type { ProtectedDailyActivity } from './protected-daily.ts';
import {
  publicNotificationCandidates,
  readPublicNotificationPreview,
} from './public-notification-preview.ts';
import type { PublicProfileStore } from './public-profile.ts';
import type { PrivatePushCandidate } from '../../shared/private-notification/index.ts';
import { privatePushQueries } from './push-private-activity.ts';
import type { ContentCapacity } from './content-capacity.ts';
import type pg from 'pg';
import { AccountError } from '../../shared/account/index.ts';
import type {
  DailyPreferences,
  PushRegistration,
  PushPreferences,
} from '../../shared/daily/index.ts';
import { defaultPushPreferences } from '../../shared/daily/index.ts';
import type { ContactAuthority, ContactStore } from './contacts.ts';
import { assertContentCapacity, assertVaultQuota } from './vault-quota.ts';
import type { MessageReadAllocations } from './message-read-allocations.ts';
import { readPushJobPage } from './push-jobs.ts';
import type {
  PushJob,
  PushJobKey,
  PushJobCursor,
  PushJobPage,
} from './push-jobs.ts';
const messagesEnabled = `NOT EXISTS(SELECT 1 FROM hash_talk.push_controls pc WHERE pc.account_id=s.account_id AND pc.device_id=s.device_id AND NOT pc.messages)`;
const callsEnabled = `NOT EXISTS(SELECT 1 FROM hash_talk.push_controls pc WHERE pc.account_id=s.account_id AND pc.device_id=s.device_id AND NOT pc.calls)`;
const authorizedDevice = `EXISTS(SELECT 1 FROM hash_talk.device_directories d,jsonb_array_elements(d.event->'devices') member WHERE d.account_id=s.account_id AND member->>'id'=s.device_id::text)`;
export class DailyStore {
  private readonly pool: pg.Pool;
  private protectedDirect?: ProtectedDailyActivity;
  private pushQueries = privatePushQueries();
  setProtectedDaily(activity: ProtectedDailyActivity): void {
    this.protectedDirect = activity;
    this.pushQueries = privatePushQueries(activity.pushSource);
  }
  private get pushEligible(): string {
    return `(${messagesEnabled} AND (${this.pushQueries.eligible} OR EXISTS(${publicNotificationCandidates('s.account_id')})))`;
  }
  private readonly contacts: ContactStore;
  private readonly capacity: ContentCapacity;
  private readonly readAllocations: MessageReadAllocations | undefined;
  private readonly profiles: Pick<PublicProfileStore, 'readById'>;
  constructor(input: {
    pool: pg.Pool;
    contacts: ContactStore;
    profiles: Pick<PublicProfileStore, 'readById'>;
    capacity: ContentCapacity;
    readAllocations: MessageReadAllocations | undefined;
  }) {
    this.profiles = input.profiles;
    this.pool = input.pool;
    this.contacts = input.contacts;
    this.capacity = input.capacity;
    this.readAllocations = input.readAllocations;
  }
  private async budget(c: pg.PoolClient, account: string): Promise<void> {
    await assertVaultQuota(c, account);
    await assertContentCapacity(c, this.capacity);
  }
  async configure(
    a: ContactAuthority,
    revision: number,
    preferences: DailyPreferences,
  ): Promise<void> {
    return this.contacts.withMessageAuthority(a, async (c) => {
      const row = await c.query<{ profile_revision: number }>(
        'SELECT profile_revision FROM hash_talk.accounts WHERE id=$1',
        [a.session.accountId],
      );
      if (row.rows[0]?.profile_revision !== revision)
        throw new AccountError(
          409,
          'Profile changed; reload your preferences.',
        );
      await c.query(
        `INSERT INTO hash_talk.daily_controls(account_id,profile_revision,online,last_seen,read_receipts) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT(account_id) DO UPDATE SET profile_revision=$2,online=$3,last_seen=$4,read_receipts=$5,receipt_epoch=CASE WHEN NOT $5 AND hash_talk.daily_controls.read_receipts THEN hash_talk.daily_controls.receipt_epoch+1 ELSE hash_talk.daily_controls.receipt_epoch END,seen_at=CASE WHEN $4 THEN hash_talk.daily_controls.seen_at ELSE NULL END,revision=hash_talk.daily_controls.revision+1
        WHERE (hash_talk.daily_controls.profile_revision,hash_talk.daily_controls.online,hash_talk.daily_controls.last_seen,hash_talk.daily_controls.read_receipts) IS DISTINCT FROM ($2,$3,$4,$5)`,
        [
          a.session.accountId,
          revision,
          preferences.online,
          false,
          preferences.readReceipts,
        ],
      );
      if (!preferences.online)
        await c.query(
          'DELETE FROM hash_talk.device_presence WHERE account_id=$1',
          [a.session.accountId],
        );
      await this.budget(c, a.session.accountId);
    });
  }
  async state(a: ContactAuthority, peer: string) {
    const rows = await this.states(a, [peer]);
    if (!rows.length) throw new AccountError(404, 'Contact unavailable.');
    return rows[0];
  }
  async states(a: ContactAuthority, peers: string[]): Promise<unknown[]> {
    return this.contacts.withMessageRead(a, async (c) => {
      const rows = await c.query<
        { peer: string; unread: number } & Record<string, unknown>
      >(
        `SELECT root.peer,coalesce(cc.revision,0) AS revision,coalesce(cc.muted_until,0)::text AS "mutedUntil",
        (SELECT count(*)::integer FROM hash_talk.message_packets m WHERE m.sender=root.peer AND m.recipient=$1 AND m.sequence>coalesce(cc.notifications_through,0) AND m.kind<>'profile' AND m.relation IS NULL AND m.body IS NOT NULL AND NOT EXISTS(SELECT 1 FROM hash_talk.message_reads mr WHERE mr.account_id=m.recipient AND mr.message_id=m.id) AND NOT EXISTS(SELECT 1 FROM hash_talk.personal_removals pr WHERE pr.account_id=$1 AND pr.kind='message' AND pr.id=m.id)) AS unread,
        coalesce(dc.online,false) AND EXISTS(SELECT 1 FROM hash_talk.device_presence p JOIN hash_talk.device_directories d ON d.account_id=p.account_id WHERE p.account_id=root.peer AND p.expires_at>now() AND EXISTS(SELECT 1 FROM jsonb_array_elements(d.event->'devices') member WHERE member->>'id'=p.device_id::text)) AS online,
        NULL::timestamptz AS "lastSeen"
        FROM unnest($2::uuid[]) root(peer) LEFT JOIN hash_talk.conversation_controls cc ON cc.account_id=$1 AND cc.peer=root.peer LEFT JOIN hash_talk.daily_controls dc ON dc.account_id=root.peer WHERE EXISTS(SELECT 1 FROM hash_talk.contact_relations cr WHERE cr.lo=least($1::uuid,root.peer) AND cr.hi=greatest($1::uuid,root.peer) AND cr.state='approved')`,
        [a.session.accountId, peers],
      );
      const protectedUnread = await this.protectedDirect?.unread(
        c,
        a.session.accountId,
        rows.rows.map(({ peer }) => peer),
      );
      return rows.rows.map((row) => ({
        ...row,
        unread: row.unread + (protectedUnread?.get(row.peer) ?? 0),
      }));
    });
  }
  async mute(
    a: ContactAuthority,
    peer: string,
    input: { revision: number; mutedUntil: number },
  ): Promise<void> {
    return this.contacts.withMessageConsent(a, peer, async (c) => {
      const r = await c.query<{ revision: number }>(
        'SELECT revision FROM hash_talk.conversation_controls WHERE account_id=$1 AND peer=$2',
        [a.session.accountId, peer],
      );
      if ((r.rows[0]?.revision ?? 0) !== input.revision)
        throw new AccountError(
          409,
          'Mute setting changed on another device; refresh.',
        );
      await c.query(
        `INSERT INTO hash_talk.conversation_controls(account_id,peer,revision,muted_until) VALUES($1,$2,1,$3) ON CONFLICT(account_id,peer) DO UPDATE SET revision=hash_talk.conversation_controls.revision+1,muted_until=$3 WHERE hash_talk.conversation_controls.muted_until<>$3`,
        [a.session.accountId, peer, input.mutedUntil],
      );
      await this.budget(c, a.session.accountId);
    });
  }
  async heartbeat(a: ContactAuthority, active: boolean): Promise<void> {
    return this.contacts.withMessageAuthority(a, async (c) => {
      const result = await c.query<{ online: boolean }>(
        'SELECT online FROM hash_talk.daily_controls WHERE account_id=$1',
        [a.session.accountId],
      );
      const prefs = result.rows[0];
      if (active && prefs?.online)
        await c.query(
          `INSERT INTO hash_talk.device_presence(account_id,device_id,expires_at) VALUES($1,$2,now()+interval '75 seconds') ON CONFLICT(account_id,device_id) DO UPDATE SET expires_at=excluded.expires_at WHERE hash_talk.device_presence.expires_at<now()+interval '45 seconds'`,
          [a.session.accountId, a.session.deviceId],
        );
      else
        await c.query(
          'DELETE FROM hash_talk.device_presence WHERE account_id=$1 AND device_id=$2',
          [a.session.accountId, a.session.deviceId],
        );
      await this.budget(c, a.session.accountId);
    });
  }
  async dismissNotifications(a: ContactAuthority, peer: string): Promise<void> {
    return this.contacts.withMessageConsent(a, peer, async (client) => {
      const result = await client.query(
        `INSERT INTO hash_talk.conversation_controls(account_id,peer,notifications_through)
         SELECT $1,$2,m.sequence FROM hash_talk.message_packets m
         WHERE m.recipient=$1 AND m.sender=$2 AND m.body IS NOT NULL
           AND m.kind<>'profile' AND m.relation IS NULL
           AND NOT EXISTS(SELECT 1 FROM hash_talk.personal_removals pr WHERE pr.account_id=$1 AND pr.kind='message' AND pr.id=m.id)
         ORDER BY m.sequence DESC LIMIT 1
         ON CONFLICT(account_id,peer) DO UPDATE SET notifications_through=excluded.notifications_through
         WHERE hash_talk.conversation_controls.notifications_through<excluded.notifications_through`,
        [a.session.accountId, peer],
      );
      const protectedChanged = await this.protectedDirect?.dismiss(
        client,
        a.session.accountId,
        peer,
      );
      if (!result.rowCount && !protectedChanged) return;
      await this.budget(client, a.session.accountId);
      this.contacts.changed(client, [a.session.accountId], {
        category: 'private-receipts',
      });
    });
  }
  async read(a: ContactAuthority, peer: string, ids: string[]): Promise<void> {
    ids = [...new Set(ids)];
    return this.contacts.withMessageConsent(a, peer, async (c) => {
      const m = await c.query<{ id: string }>(
        `SELECT m.id FROM hash_talk.message_packets m JOIN hash_talk.message_references r ON r.message_id=m.id AND r.account_id=$1 AND r.device_id=$3 AND r.status='received' WHERE m.id=ANY($4::uuid[]) AND m.sender=$2 AND m.recipient=$1 AND m.body IS NOT NULL AND m.relation IS NULL AND m.kind<>'profile' AND NOT EXISTS(SELECT 1 FROM hash_talk.personal_removals pr WHERE pr.account_id=$1 AND pr.kind='message' AND pr.id=m.id)`,
        [a.session.accountId, peer, a.session.deviceId, ids],
      );
      const nativeIds = new Set(m.rows.map(({ id }) => id));
      const protectedIds = ids.filter((id) => !nativeIds.has(id));
      const protectedRead = await this.readProtected(c, a, {
        peer,
        ids: protectedIds,
      });
      const nativeRead = await this.readNative(c, a, {
        peer,
        ids: [...nativeIds],
      });
      if (protectedRead.changed || nativeRead.changed) {
        await this.budget(c, a.session.accountId);
        this.contacts.changed(c, [a.session.accountId], {
          category: 'private-receipts',
        });
      }
      if (protectedRead.shared || nativeRead.shared)
        this.contacts.changed(c, [peer], { category: 'private-receipts' });
    });
  }
  private async readProtected(
    client: pg.PoolClient,
    authority: ContactAuthority,
    input: { peer: string; ids: string[] },
  ) {
    if (!input.ids.length) return { changed: false, shared: false };
    if (!this.protectedDirect)
      throw new AccountError(
        409,
        'Read receipt requires messages received and preserved on this device.',
      );
    return this.protectedDirect.read(client, authority, input.peer, input.ids);
  }
  private async readNative(
    c: pg.PoolClient,
    a: ContactAuthority,
    input: { peer: string; ids: string[] },
  ) {
    const { ids, peer } = input;
    if (!ids.length) return { changed: false, shared: false };
    if (
      this.readAllocations &&
      !(await this.readAllocations.prepare(c, {
        accountId: a.session.accountId,
        peer,
        deviceId: a.session.deviceId,
        ids,
      }))
    )
      return { changed: false, shared: false };
    const updated = await c.query<{ share_epoch: number | null }>(
      `INSERT INTO hash_talk.message_reads(account_id,message_id,share_epoch) SELECT $1,unnest($2::uuid[]),CASE WHEN dc.read_receipts THEN dc.receipt_epoch ELSE NULL END FROM (SELECT 1) root LEFT JOIN hash_talk.daily_controls dc ON dc.account_id=$1 ON CONFLICT(account_id,message_id) DO UPDATE SET share_epoch=excluded.share_epoch WHERE hash_talk.message_reads.share_epoch IS DISTINCT FROM excluded.share_epoch RETURNING share_epoch`,
      [a.session.accountId, ids],
    );
    return {
      changed: !!updated.rowCount,
      shared: updated.rows.some(({ share_epoch }) => share_epoch !== null),
    };
  }
  async receipts(a: ContactAuthority, ids: string[]): Promise<string[]> {
    return this.contacts.withMessageRead(a, async (c) => {
      const rows = await c.query<{ id: string }>(
        `SELECT m.id FROM hash_talk.message_packets m JOIN hash_talk.message_reads r ON r.message_id=m.id AND r.account_id=m.recipient JOIN hash_talk.daily_controls dc ON dc.account_id=m.recipient AND dc.read_receipts AND dc.receipt_epoch=r.share_epoch WHERE m.sender=$1 AND m.id=ANY($2::uuid[]) AND m.body IS NOT NULL AND EXISTS(SELECT 1 FROM hash_talk.contact_relations cr WHERE cr.lo=least(m.sender,m.recipient) AND cr.hi=greatest(m.sender,m.recipient) AND cr.state='approved')`,
        [a.session.accountId, ids],
      );
      const protectedIds =
        (await this.protectedDirect?.receipts(c, a.session.accountId, ids)) ??
        [];
      return [...rows.rows.map((row) => row.id), ...protectedIds];
    });
  }
  async subscribe(
    a: ContactAuthority,
    subscription: PushRegistration | null,
  ): Promise<void> {
    return this.contacts.withMessageAuthority(a, async (c) => {
      if (!subscription) {
        await c.query(
          'DELETE FROM hash_talk.push_subscriptions WHERE account_id=$1 AND device_id=$2',
          [a.session.accountId, a.session.deviceId],
        );
        return;
      }
      const claimed = await c.query(
        'SELECT 1 FROM hash_talk.push_subscriptions WHERE endpoint=$1 AND (account_id<>$2 OR device_id<>$3)',
        [subscription.endpoint, a.session.accountId, a.session.deviceId],
      );
      if (claimed.rowCount)
        throw new AccountError(
          409,
          'Subscription already linked; remove it from the previous account.',
        );
      const text = JSON.stringify(subscription);
      await c.query(
        `INSERT INTO hash_talk.push_subscriptions(account_id,device_id,endpoint,subscription,charge) VALUES($1,$2,$3,$4::jsonb,$5) ON CONFLICT(account_id,device_id) DO UPDATE SET endpoint=$3,subscription=$4::jsonb,charge=$5,attempts=0 WHERE hash_talk.push_subscriptions.subscription<>$4::jsonb`,
        [
          a.session.accountId,
          a.session.deviceId,
          subscription.endpoint,
          text,
          Buffer.byteLength(text) + 512,
        ],
      );
      await this.budget(c, a.session.accountId);
    });
  }
  async publicPreview(a: ContactAuthority) {
    return readPublicNotificationPreview(this.contacts, a, this.profiles);
  }
  async privateCandidates(
    a: ContactAuthority,
  ): Promise<PrivatePushCandidate[]> {
    return this.contacts.withMessageRead(a, async (c) => {
      const result = await c.query<{ value: PrivatePushCandidate }>(
        `SELECT candidate.* FROM hash_talk.push_subscriptions s CROSS JOIN LATERAL (${this.pushQueries.rows}) candidate WHERE s.account_id=$1 AND s.device_id=$2 AND ${authorizedDevice} AND ${messagesEnabled} LIMIT 2`,
        [a.session.accountId, a.session.deviceId],
      );
      return result.rows.map((row) => row.value);
    });
  }
  async check(a: ContactAuthority): Promise<boolean> {
    return this.contacts.withMessageRead(a, async (c) => {
      const r = await c.query(
        `SELECT 1 FROM hash_talk.push_subscriptions s WHERE s.account_id=$1 AND s.device_id=$2 AND ${authorizedDevice} AND ${this.pushEligible}`,
        [a.session.accountId, a.session.deviceId],
      );
      return Boolean(r.rowCount);
    });
  }
  async pushPreferences(a: ContactAuthority): Promise<PushPreferences> {
    return this.contacts.withMessageRead(a, async (c) => {
      const row = await c.query<PushPreferences>(
        'SELECT messages,calls,show_calls AS "showCalls" FROM hash_talk.push_controls WHERE account_id=$1 AND device_id=$2',
        [a.session.accountId, a.session.deviceId],
      );
      return row.rows[0] ?? { ...defaultPushPreferences };
    });
  }
  async configurePush(
    a: ContactAuthority,
    prefs: PushPreferences,
  ): Promise<void> {
    return this.contacts.withMessageAuthority(a, async (c) => {
      await c.query(
        `INSERT INTO hash_talk.push_controls(account_id,device_id,messages,calls,show_calls) VALUES($1,$2,$3,$4,$5) ON CONFLICT(account_id,device_id) DO UPDATE SET messages=$3,calls=$4,show_calls=$5 WHERE (hash_talk.push_controls.messages,hash_talk.push_controls.calls,hash_talk.push_controls.show_calls) IS DISTINCT FROM ($3,$4,$5)`,
        [
          a.session.accountId,
          a.session.deviceId,
          prefs.messages,
          prefs.calls,
          prefs.showCalls,
        ],
      );
      await this.budget(c, a.session.accountId);
    });
  }
  /** Coordinator supplies the same short authorization transaction used for call admission. */
  async callDevices(c: pg.PoolClient, account: string): Promise<string[]> {
    const rows = await c.query<{ device_id: string }>(
      `SELECT s.device_id FROM hash_talk.push_subscriptions s WHERE s.account_id=$1 AND ${authorizedDevice} AND ${callsEnabled} LIMIT 32`,
      [account],
    );
    return rows.rows.map((row) => row.device_id);
  }
  async callJobs(account: string, devices: string[]): Promise<PushJob[]> {
    return (
      await this.pool.query<PushJob>(
        `SELECT s.account_id,s.device_id,s.generation::text,s.subscription,s.attempts FROM hash_talk.push_subscriptions s WHERE s.account_id=$1 AND s.device_id=ANY($2::uuid[]) AND ${authorizedDevice} AND ${callsEnabled} LIMIT 32`,
        [account, devices],
      )
    ).rows;
  }
  async callEligible(job: PushJob): Promise<boolean> {
    return Boolean(
      (
        await this.pool.query(
          `SELECT 1 FROM hash_talk.push_subscriptions s WHERE s.account_id=$1 AND s.device_id=$2 AND s.subscription=$3::jsonb AND ${authorizedDevice} AND ${callsEnabled}`,
          [job.account_id, job.device_id, JSON.stringify(job.subscription)],
        )
      ).rowCount,
    );
  }
  async retireCallSubscription(job: PushJob): Promise<void> {
    await this.pool.query(
      'DELETE FROM hash_talk.push_subscriptions WHERE account_id=$1 AND device_id=$2 AND subscription=$3::jsonb',
      [job.account_id, job.device_id, JSON.stringify(job.subscription)],
    );
  }
  async pushState(
    a: ContactAuthority,
  ): Promise<{ registered: boolean; showCalls: boolean; calls: boolean }> {
    return this.contacts.withMessageRead(a, async (c) => {
      const rows = await c.query<{ showCalls: boolean; calls: boolean }>(
        `SELECT coalesce(pc.show_calls,true) AS "showCalls",coalesce(pc.calls,true) AS calls FROM hash_talk.push_subscriptions s LEFT JOIN hash_talk.push_controls pc USING(account_id,device_id) WHERE s.account_id=$1 AND s.device_id=$2 AND ${authorizedDevice}`,
        [a.session.accountId, a.session.deviceId],
      );
      return {
        registered: !!rows.rows[0],
        showCalls: rows.rows[0]?.showCalls ?? true,
        calls: rows.rows[0]?.calls ?? true,
      };
    });
  }
  async jobs(): Promise<PushJob[]> {
    return (await this.jobPage(null)).items;
  }
  async jobPage(after: PushJobCursor | null): Promise<PushJobPage> {
    if (!after) await this.cleanPushJobs();
    return readPushJobPage(this.pool, after);
  }
  private async cleanPushJobs(): Promise<void> {
    await this.pool.query(
      `DELETE FROM hash_talk.device_presence WHERE (account_id,device_id) IN (SELECT account_id,device_id FROM hash_talk.device_presence WHERE expires_at<now() LIMIT 16)`,
    );
    await this.pool.query(
      `DELETE FROM hash_talk.push_subscriptions s WHERE (s.account_id,s.device_id) IN (SELECT s.account_id,s.device_id FROM hash_talk.push_subscriptions s WHERE NOT ${authorizedDevice} LIMIT 16)`,
    );
    await this.pool.query(
      `DELETE FROM hash_talk.push_controls pc WHERE (pc.account_id,pc.device_id) IN (SELECT s.account_id,s.device_id FROM hash_talk.push_controls s WHERE NOT ${authorizedDevice} LIMIT 16)`,
    );
  }
  async nextPushAttempt(
    active: readonly PushJobKey[] = [],
  ): Promise<number | null> {
    const result = await this.pool.query<{ at: Date | null }>(
      `SELECT min(next_attempt) AS at FROM hash_talk.push_subscriptions s WHERE pending AND attempts<3
       AND NOT EXISTS(SELECT 1 FROM jsonb_to_recordset($1::jsonb) AS active(account_id uuid,device_id uuid)
                      WHERE active.account_id=s.account_id AND active.device_id=s.device_id)`,
      [
        JSON.stringify(
          active.map(({ account_id, device_id }) => ({
            account_id,
            device_id,
          })),
        ),
      ],
    );
    return result.rows[0]?.at?.getTime() ?? null;
  }
  async eligible(job: PushJob): Promise<boolean> {
    return Boolean(
      (
        await this.pool.query(
          `SELECT 1 FROM hash_talk.push_subscriptions s WHERE s.account_id=$1 AND s.device_id=$2 AND s.generation=$3 AND ${authorizedDevice} AND ${this.pushEligible}`,
          [job.account_id, job.device_id, job.generation],
        )
      ).rowCount,
    );
  }
  async finish(
    job: PushJob,
    outcome: 'sent' | 'retry' | 'gone',
  ): Promise<void> {
    const args = [job.account_id, job.device_id, job.generation];
    if (outcome === 'gone') {
      await this.pool.query(
        'DELETE FROM hash_talk.push_subscriptions WHERE account_id=$1 AND device_id=$2 AND generation=$3',
        args,
      );
      return;
    }
    await this.pool.query(
      `UPDATE hash_talk.push_subscriptions SET pending=CASE WHEN $4='retry' AND attempts<2 THEN true ELSE false END,attempts=CASE WHEN $4='retry' THEN least(attempts+1,3) ELSE 0 END,next_attempt=CASE WHEN $4='retry' THEN now()+interval '60 seconds' ELSE now() END WHERE account_id=$1 AND device_id=$2 AND generation=$3`,
      [...args, outcome],
    );
  }
}
/** Called inside message admission: one coalesced marker per subscribed device. */
export async function enqueuePush(
  c: Pick<pg.PoolClient, 'query'>,
  recipient: string,
  sender: string,
): Promise<void> {
  await c.query(
    `UPDATE hash_talk.push_subscriptions SET pending=true,generation=generation+1,attempts=0,next_attempt=now() WHERE account_id=$1 AND NOT EXISTS(SELECT 1 FROM hash_talk.conversation_controls cc WHERE cc.account_id=$1 AND cc.peer=$2 AND cc.muted_until>(extract(epoch FROM now())*1000)::bigint)`,
    [recipient, sender],
  );
}

/** GroupStore has already authorized and bounded this concrete membership snapshot. */
export async function admitGroupNotification(
  client: pg.PoolClient,
  input: {
    groupId: string;
    sender: string | null;
    kind: string;
    accounts: string[];
  },
): Promise<void> {
  if (input.kind === 'profile') return;
  if (input.accounts.length > 200)
    throw new Error('Group audience limit exceeded.');
  await client.query(
    `UPDATE hash_talk.push_subscriptions s SET pending=true,generation=generation+1,attempts=0,next_attempt=now() WHERE s.account_id=ANY($1::uuid[]) AND ($2::uuid IS NULL OR s.account_id<>$2) AND NOT EXISTS(SELECT 1 FROM hash_talk.group_controls c WHERE c.account_id=s.account_id AND c.group_id=$3 AND c.muted_until>(extract(epoch FROM now())*1000)::bigint)`,
    [input.accounts, input.sender, input.groupId],
  );
}
