import { protectedBackupPage } from './direct-backup.ts';
import {
  accountRecoveryRows,
  requireRecoveryCodes,
  readyArchiveMaterial,
} from './archive-material.ts';
import { requireProtectedRecipients } from './protected-accounts.ts';
import type { ProtectedAccounts } from './protected-accounts.ts';
import { assertProtectedRelation } from './direct-relations.ts';
import type { PoolClient } from 'pg';
import { AccountError } from '../../shared/account/index.ts';
import { digest, eventHash } from '../../shared/devices/index.ts';
import type { DirectoryEvent } from '../../shared/devices/index.ts';
import { archiveDeviceId } from '../../shared/openmls-pilot/archive-access.ts';
import type { ArchiveAccess } from '../../shared/openmls-pilot/archive-access.ts';
import type {
  ArchiveEnvelopes,
  ConversationScope,
  EncodedConversationArchive,
} from '../../shared/openmls-pilot/index.ts';
import { liveRosterMember } from '../../shared/openmls-pilot/live-delivery.ts';
import type { ProtectedMediaBlock } from '../../shared/openmls-pilot/media.ts';
import { matchesLiveAudience } from '../../shared/openmls-pilot/protected-delivery.ts';
import type {
  ProtectedDelivery,
  ProtectedFollowUpManifest,
  ProtectedOpeningManifest,
  ProtectedManifest,
  ProtectedPublication,
} from '../../shared/openmls-pilot/protected-delivery.ts';
import type {
  AttachmentStore,
  ContactAuthority,
  ContactStore,
  DeviceStore,
  MessageStore,
} from '../database/index.ts';
import {
  availableLivePackages,
  claimLivePackages,
} from './live-package-store.ts';
import type { PilotDeviceBinding } from '../../shared/openmls-pilot/device-binding.ts';
import type { RecoveryCodeProof } from '../../shared/openmls-pilot/recovery-code.ts';
import { latestProtectedMessages } from './latest-messages.ts';
import { presentProtectedRows } from './kept-rows.ts';
import { readProtectedThread } from './thread-store.ts';
import { attachProtectedDirectOnce, enqueuePush } from '../database/index.ts';

type ProtectedContacts = Pick<
  ContactStore,
  | 'withMaintenance'
  | 'withMessageRead'
  | 'withMessageConsent'
  | 'withMessageParticipants'
  | 'messageDeliveryAllowed'
  | 'messageDeliveryBatch'
  | 'changed'
>;

type ArchiveDirectories = ArchiveEnvelopes<DirectoryEvent>;
const inboxPageSize = 16;

interface StoredCopy {
  hash: string;
  /** This device, or the account it belongs to, already received the copy. */
  received: boolean;
  /** Missing on a device that was not ready when the message was sent. */
  envelope: string | null;
}

interface ArchiveRecord {
  sender: string;
  recipient: string;
  received: boolean;
  scope: ConversationScope;
  archive: EncodedConversationArchive;
  media: ProtectedMediaBlock | null;
}

interface ProtectedSend {
  authority: ContactAuthority;
  publication: ProtectedPublication;
  hash: string;
}

const missingDelivery = () =>
  new AccountError(404, 'Experimental delivery is unavailable.');
const staleOpening = () =>
  new AccountError(
    409,
    'Experimental MLS session requires a new opening.',
    'stale-send-material',
  );
const staleArchiveAccess = () =>
  new AccountError(
    409,
    'Experimental archive access changed during sending.',
    'stale-send-material',
  );

export class PilotProtectedDeliveryStore {
  private readonly accounts: ProtectedAccounts;
  private readonly contacts: ProtectedContacts;
  private readonly devices: Pick<DeviceStore, 'currentInTransaction'>;
  private readonly quota: Pick<MessageStore, 'assertProtectedQuota'>;
  private readonly attachments: Pick<AttachmentStore, 'admit'> | undefined;

  constructor({
    accounts,
    contacts,
    devices,
    attachments,
    quota,
  }: {
    accounts: ProtectedAccounts;
    contacts: ProtectedContacts;
    devices: Pick<DeviceStore, 'currentInTransaction'>;
    attachments?: Pick<AttachmentStore, 'admit'> | undefined;
    quota: Pick<MessageStore, 'assertProtectedQuota'>;
  }) {
    this.accounts = accounts;
    this.contacts = contacts;
    this.devices = devices;
    this.attachments = attachments;
    this.quota = quota;
  }

  private async directories(
    client: PoolClient,
    sender: string,
    recipient: string,
  ): Promise<ArchiveDirectories> {
    return {
      sender: await this.devices.currentInTransaction(client, sender),
      recipient: await this.devices.currentInTransaction(client, recipient),
    };
  }

  async material(
    authority: ContactAuthority,
    peer: string,
  ): Promise<
    ArchiveEnvelopes<ArchiveAccess[]> & {
      packages: PilotDeviceBinding[];
      recovery: ArchiveEnvelopes<RecoveryCodeProof>;
    }
  > {
    return this.contacts.withMessageConsent(authority, peer, async (client) => {
      requireProtectedRecipients(this.accounts, [peer]);
      const { sender, recipient } = await this.directories(
        client,
        authority.session.accountId,
        peer,
      );
      // Without a code there is no key to open this later: the message waits.
      await requireRecoveryCodes(client, sender.accountId, [
        sender.accountId,
        recipient.accountId,
      ]);
      const recovery = new Map(
        (
          await accountRecoveryRows(client, [
            sender.accountId,
            recipient.accountId,
          ])
        ).map(({ accountId, proof }) => [accountId, proof]),
      );
      const archive = {
        sender: await this.activeAccess(client, sender),
        recipient: await this.activeAccess(client, recipient),
      };
      const packages = await availableLivePackages(client, {
        access: [...archive.sender, ...archive.recipient],
        heads: new Map([
          [sender.accountId, await eventHash(sender)],
          [recipient.accountId, await eventHash(recipient)],
        ]),
      });
      return {
        ...archive,
        packages: packages.map(({ record }) => record),
        recovery: {
          sender: recovery.get(sender.accountId)!,
          recipient: recovery.get(recipient.accountId)!,
        },
      };
    });
  }

  backupMaterial(authority: ContactAuthority) {
    return this.contacts.withMessageRead(authority, async (client) => {
      const material = await readyArchiveMaterial(client, [
        authority.session.accountId,
      ]);
      return material[0];
    });
  }

  backupPage(authority: ContactAuthority, after: string) {
    return protectedBackupPage(this.contacts, authority, after);
  }
  thread(
    authority: ContactAuthority,
    peer: string,
    before: string | null,
    selection: {
      message?: string;
      profileOnly?: boolean;
      latest?: boolean;
      known?: readonly string[];
    } = {},
  ) {
    return readProtectedThread(this.contacts, {
      authority,
      peer,
      before,
      ...selection,
    });
  }

  latest(authority: ContactAuthority, peers: readonly string[]) {
    return latestProtectedMessages(this.contacts, authority, peers);
  }

  present(authority: ContactAuthority, rows: readonly string[]) {
    return presentProtectedRows(this.contacts, authority, rows);
  }

  receipt(authority: ContactAuthority, peer: string, id: string) {
    return this.contacts.withMessageParticipants(
      authority,
      () => Promise.resolve(peer),
      async (client) => {
        const { rows } = await client.query<{ hash: string }>(
          `SELECT hash FROM hash_talk.protected_deliveries
           WHERE id = $1 AND sender = $2 AND recipient = $3`,
          [id, authority.session.accountId, peer],
        );
        return { hash: rows[0]?.hash ?? null };
      },
    );
  }

  /** The devices that can receive their own copy now. The account key opens the
   * same message on the others once they have the recovery code. */
  private async activeAccess(
    client: PoolClient,
    directory: DirectoryEvent,
  ): Promise<ArchiveAccess[]> {
    const result = await client.query<{ record: ArchiveAccess }>(
      `SELECT record FROM hash_talk.protected_archive_access
       WHERE account_id = $1 AND device_id = ANY($2::uuid[]) ORDER BY device_id`,
      [directory.accountId, directory.devices.map(({ id }) => id)],
    );
    return result.rows.map(({ record }) => record);
  }

  async publish({
    authority,
    publication,
    hash,
  }: ProtectedSend): Promise<void> {
    const { senderAccount, recipientAccount, id } = publication.manifest.scope;
    await this.contacts.withMessageParticipants(
      authority,
      () => Promise.resolve(recipientAccount),
      async (client) => {
        if (await this.alreadyAccepted(client, { id, senderAccount, hash }))
          return;
        if (
          !(await this.contacts.messageDeliveryAllowed(
            client,
            senderAccount,
            recipientAccount,
          ))
        )
          throw new AccountError(
            404,
            'Contact unavailable for this operation.',
          );
        const { manifest } = publication;
        if (manifest.socialMedia)
          throw new AccountError(
            400,
            'Handle media cannot enter a private conversation.',
          );
        const access = await this.checkGrants(client, manifest);
        await assertProtectedRelation(client, manifest);
        if (manifest.version === 3)
          await this.checkOpening(client, manifest, access);
        await this.admitMedia(client, publication);
        if (manifest.viewOnceHash) await this.admitOnce(client, manifest);
        await this.insert(client, publication, hash);
        await this.quota.assertProtectedQuota(
          client,
          senderAccount,
          recipientAccount,
        );
        if (!manifest.relation && manifest.bodyKind !== 'profile')
          await enqueuePush(client, recipientAccount, senderAccount);
        this.contacts.changed(client, [senderAccount, recipientAccount], {
          category: 'private-messages',
        });
        if (manifest.version === 2)
          await claimLivePackages(client, { access, opening: manifest });
      },
    );
  }

  private async admitOnce(client: PoolClient, manifest: ProtectedManifest) {
    const { rows } = await client.query<{
      recovery_proof: RecoveryCodeProof | null;
    }>(
      'SELECT recovery_proof FROM hash_talk.protected_accounts WHERE account_id=$1',
      [manifest.scope.recipientAccount],
    );
    const key = rows[0]?.recovery_proof?.reference.archiveKey;
    if (!key) throw staleArchiveAccess();
    await attachProtectedDirectOnce(client, manifest, await digest(key));
  }

  async onceParent(
    client: Pick<PoolClient, 'query'>,
    input: { id: string; hash: string; sender: string; recipient: string },
  ): Promise<boolean> {
    const found = await client.query(
      `SELECT id FROM hash_talk.protected_deliveries WHERE id=$1 AND sender=$2 AND recipient=$3 AND deletion IS NULL AND copy->'manifest'->>'viewOnceHash'=$4 AND NOT EXISTS (SELECT 1 FROM hash_talk.personal_removals WHERE account_id=$3 AND kind='message' AND id=$1) FOR SHARE`,
      [input.id, input.sender, input.recipient, input.hash],
    );
    return found.rowCount === 1;
  }

  private async admitMedia(
    client: PoolClient,
    publication: ProtectedPublication,
  ) {
    const { media } = publication;
    if (!media) return;
    if (!this.attachments)
      throw new AccountError(
        404,
        'Protected attachment uploads are unavailable.',
      );
    await this.attachments.admit(client, {
      id: media.scope.id,
      sender: media.scope.senderAccount,
      recipient: media.scope.recipientAccount,
      attachments: media.refs,
    });
  }

  private async alreadyAccepted(
    client: PoolClient,
    input: { id: string; senderAccount: string; hash: string },
  ): Promise<boolean> {
    const result = await client.query<{ sender: string; hash: string }>(
      'SELECT sender, hash FROM hash_talk.protected_deliveries WHERE id = $1',
      [input.id],
    );
    const row = result.rows[0];
    if (!row) return false;
    if (row.sender !== input.senderAccount || row.hash !== input.hash)
      throw new AccountError(
        409,
        'Experimental message identifier already used.',
      );
    return true;
  }

  private async checkGrants(
    client: PoolClient,
    manifest: ProtectedManifest,
  ): Promise<ArchiveAccess[]> {
    const { scope, senderDirectory, recipientDirectory, grants } = manifest;
    const { sender, recipient } = await this.directories(
      client,
      scope.senderAccount,
      scope.recipientAccount,
    );
    if (
      (await eventHash(sender)) !== senderDirectory ||
      (await eventHash(recipient)) !== recipientDirectory
    )
      throw staleArchiveAccess();
    await accountRecoveryRows(client, [
      scope.senderAccount,
      scope.recipientAccount,
    ]);
    const active = [
      ...(await this.activeAccess(client, sender)),
      ...(await this.activeAccess(client, recipient)),
    ];
    const expected = new Map(
      await Promise.all(
        active.map(
          async ({ body }) =>
            [archiveDeviceId(body), await digest(body.archiveKey)] as const,
        ),
      ),
    );
    const senderDevice = archiveDeviceId({
      accountId: scope.senderAccount,
      deviceId: scope.senderDevice,
    });
    if (
      !expected.has(senderDevice) ||
      expected.size !== grants.length ||
      grants.some(
        (grant) => expected.get(archiveDeviceId(grant)) !== grant.keyHash,
      )
    )
      throw staleArchiveAccess();
    return active;
  }

  private async findOpening(
    client: PoolClient,
    manifest: ProtectedFollowUpManifest,
  ): Promise<ProtectedOpeningManifest | undefined> {
    const { id, hash } = manifest.opening;
    const { rows } = await client.query<{ manifest: ProtectedOpeningManifest }>(
      `SELECT copy->'manifest' AS manifest FROM hash_talk.protected_deliveries
       WHERE id = $1 AND hash = $2 AND copy->'manifest'->>'version' = '2'`,
      [id, hash],
    );
    const opening = rows[0]?.manifest;
    return opening && matchesLiveAudience(opening, manifest)
      ? opening
      : undefined;
  }

  private async checkOpening(
    client: PoolClient,
    manifest: ProtectedFollowUpManifest,
    access: ArchiveAccess[],
  ): Promise<void> {
    const opening = await this.findOpening(client, manifest);
    const { senderAccount: accountId, senderDevice: deviceId } = manifest.scope;
    if (!opening || !liveRosterMember(opening.roster, { accountId, deviceId }))
      throw staleOpening();
    const activeKeys = new Map(
      access.map(({ body }) => [archiveDeviceId(body), body.signingKey]),
    );
    if (
      opening.roster.members.some(
        (member) =>
          activeKeys.get(archiveDeviceId(member)) !== member.signingKey,
      )
    )
      throw staleOpening();
  }

  private async insert(
    client: PoolClient,
    publication: ProtectedPublication,
    hash: string,
  ): Promise<void> {
    const { envelopes, ...copy } = publication;
    const { id, senderAccount, recipientAccount } = copy.manifest.scope;
    const grants = copy.manifest.grants.map(
      ({ accountId, deviceId }, index) => ({
        account_id: accountId,
        device_id: deviceId,
        envelope: envelopes[index],
      }),
    );
    // Hash the application packet alone so a replay cannot change its Welcome or reference.
    const liveHash = copy.live ? await digest(copy.live.message) : null;
    const result = await client.query(
      `WITH inserted AS (
         INSERT INTO hash_talk.protected_deliveries (id, sender, recipient, hash, copy, live_message_hash,kind,charge,sender_charge,recipient_charge)
         SELECT $1,$2,$3,$4,$5,$7,CASE WHEN $5::jsonb ? 'media' THEN 'attachment' WHEN $5::jsonb->'manifest'->>'bodyKind'='profile' THEN 'profile' ELSE 'text' END,c.charge,c.sender_charge,c.recipient_charge FROM hash_talk.protected_direct_charges($5::jsonb,$6::jsonb,$2::uuid,$3::uuid) c ON CONFLICT DO NOTHING RETURNING id
       )
       INSERT INTO hash_talk.protected_grants (message_id, account_id, device_id, envelope)
       SELECT id, target.account_id, target.device_id, target.envelope FROM inserted
       CROSS JOIN jsonb_to_recordset($6) AS target (account_id uuid, device_id uuid, envelope text)`,
      [
        id,
        senderAccount,
        recipientAccount,
        hash,
        copy,
        JSON.stringify(grants),
        liveHash,
      ],
    );
    if (
      !result.rowCount &&
      !(await this.alreadyAccepted(client, { id, senderAccount, hash }))
    )
      throw new AccountError(
        409,
        'Experimental MLS application packet was already published.',
      );
  }

  async inbox(
    authority: ContactAuthority,
    after: string,
  ): Promise<{ ids: string[]; next: string | null }> {
    const { accountId, deviceId } = authority.session;
    return this.contacts.withMessageRead(authority, async (client) => {
      const { rows } = await client.query<{
        id: string;
        sequence: string;
        peer: string;
      }>(
        `SELECT pending.message_id AS id, pending.sequence::text,
                CASE WHEN message.sender = $1 THEN message.recipient ELSE message.sender END AS peer
         FROM hash_talk.protected_grants AS pending
         JOIN hash_talk.protected_deliveries AS message ON message.id = pending.message_id
         WHERE pending.account_id = $1 AND pending.device_id = $2
           AND NOT pending.received AND pending.sequence > $3
           AND NOT EXISTS (SELECT 1 FROM hash_talk.personal_removals AS removed
                           WHERE removed.account_id = $1 AND removed.kind = 'message' AND (removed.id = message.id OR removed.id::text=message.copy->'manifest'->'relation'->>'id'))
         ORDER BY pending.sequence LIMIT $4`,
        [accountId, deviceId, after, inboxPageSize],
      );
      const peers = [...new Set(rows.map(({ peer }) => peer))];
      const allowed = peers.length
        ? await this.contacts.messageDeliveryBatch(client, accountId, peers)
        : new Set<string>();
      return {
        ids: rows.filter(({ peer }) => allowed.has(peer)).map(({ id }) => id),
        next: rows.length === inboxPageSize ? rows.at(-1)!.sequence : null,
      };
    });
  }

  async delivery(
    authority: ContactAuthority,
    id: string,
  ): Promise<ProtectedDelivery> {
    return this.withCopy(authority, id, async (client, row) => {
      const { envelope } = row;
      if (envelope === null) throw missingDelivery();
      const result = await client.query<{
        copy: Omit<ProtectedDelivery, 'envelope'>;
      }>('SELECT copy FROM hash_talk.protected_deliveries WHERE id = $1', [id]);
      const copy = result.rows[0]?.copy;
      if (!copy) throw missingDelivery();
      const { live, ...protectedCopy } = copy;
      const opening = await this.deliveryOpening(client, copy.manifest);
      return {
        ...protectedCopy,
        envelope,
        ...(opening &&
        live &&
        liveRosterMember(opening.roster, authority.session)
          ? { live }
          : {}),
      };
    });
  }

  private async deliveryOpening(
    client: PoolClient,
    manifest: ProtectedManifest,
  ) {
    switch (manifest.version) {
      case 2:
        return manifest;
      case 3:
        return this.findOpening(client, manifest);
      default:
        return undefined;
    }
  }

  async acknowledge(
    authority: ContactAuthority,
    id: string,
    hash: string,
  ): Promise<void> {
    const { accountId, deviceId } = authority.session;
    await this.withCopy(authority, id, async (client, row) => {
      if (hash !== row.hash)
        throw new AccountError(
          409,
          'Experimental receipt differs from its delivery.',
        );
      await client.query(
        `UPDATE hash_talk.protected_grants SET received = true
         WHERE message_id = $1 AND account_id = $2 AND device_id = $3 AND NOT received`,
        [id, accountId, deviceId],
      );
      await client.query(
        `UPDATE hash_talk.protected_deliveries SET recipient_received = true
         WHERE id = $1 AND recipient = $2 AND NOT recipient_received`,
        [id, accountId],
      );
    });
  }

  /** A wallet-confirmed recovery candidate may fetch only the account-encrypted copy. */
  async history(
    accountId: string,
    id: string,
  ): Promise<
    Pick<ArchiveRecord, 'scope' | 'archive'> & { media?: ProtectedMediaBlock }
  > {
    return this.contacts.withMaintenance(async (client) => {
      const result = await client.query<ArchiveRecord>(
        `SELECT sender, recipient, copy->'manifest'->'scope' AS scope, copy->'archive' AS archive,
                copy->'media' AS media,
                recipient_received AS received
         FROM hash_talk.protected_deliveries m WHERE id = $1 AND (sender = $2 OR recipient = $2)
           AND deletion IS NULL
           AND NOT EXISTS (SELECT 1 FROM hash_talk.personal_removals AS removed
                           WHERE removed.account_id = $2 AND removed.kind = 'message' AND (removed.id = $1 OR removed.id::text=m.copy->'manifest'->'relation'->>'id'))`,
        [id, accountId],
      );
      const row = result.rows[0];
      if (!row) throw missingDelivery();
      if (
        row.recipient === accountId &&
        !row.received &&
        !(await this.contacts.messageDeliveryAllowed(
          client,
          accountId,
          row.sender,
        ))
      )
        throw new AccountError(
          423,
          'Delivery suspended. Renewed consent is required.',
        );
      return {
        scope: row.scope,
        archive: row.archive,
        ...(row.media ? { media: row.media } : {}),
      };
    });
  }

  /** The copy this device may open: with its own grant, or with the account key
   * when the account has a recovery code. */
  private async withCopy<T>(
    authority: ContactAuthority,
    id: string,
    work: (client: PoolClient, copy: StoredCopy) => Promise<T>,
  ): Promise<T> {
    const { accountId, deviceId } = authority.session;
    const peer = async (client: PoolClient) => {
      const result = await client.query<{ peer: string }>(
        `SELECT CASE WHEN sender = $2 THEN recipient ELSE sender END AS peer
         FROM hash_talk.protected_deliveries WHERE id = $1 AND (sender = $2 OR recipient = $2)`,
        [id, accountId],
      );
      return result.rows[0]?.peer ?? accountId;
    };
    return this.contacts.withMessageParticipants(
      authority,
      peer,
      async (client, participants) => {
        const other = participants.find(
          (participant) => participant !== accountId,
        );
        if (!other) throw missingDelivery();
        const result = await client.query<StoredCopy>(
          `SELECT message.hash, target.envelope,
                  CASE WHEN message.recipient = $2 THEN message.recipient_received
                    ELSE EXISTS (SELECT 1 FROM hash_talk.protected_grants AS receipt
                      WHERE receipt.message_id = message.id AND receipt.account_id = $2 AND receipt.received) END AS received
           FROM hash_talk.protected_deliveries AS message
           JOIN hash_talk.protected_devices AS device ON device.account_id = $2 AND device.device_id = $3
           LEFT JOIN hash_talk.protected_grants AS target ON target.message_id = message.id AND target.account_id = $2 AND target.device_id = $3
           WHERE message.id = $1 AND (message.sender = $2 OR message.recipient = $2) AND message.deletion IS NULL
             AND (target.message_id IS NOT NULL OR EXISTS (SELECT 1 FROM hash_talk.protected_accounts AS account WHERE account.account_id = $2 AND account.recovery_proof IS NOT NULL))
             AND NOT EXISTS (SELECT 1 FROM hash_talk.personal_removals AS removed
                             WHERE removed.account_id = $2 AND removed.kind = 'message' AND (removed.id = $1 OR removed.id::text=message.copy->'manifest'->'relation'->>'id'))`,
          [id, accountId, deviceId],
        );
        const row = result.rows[0];
        if (!row) throw missingDelivery();
        if (
          !row.received &&
          !(await this.contacts.messageDeliveryAllowed(
            client,
            accountId,
            other,
          ))
        )
          throw new AccountError(
            423,
            'Delivery suspended. Renewed consent is required.',
          );
        return work(client, row);
      },
    );
  }
}
