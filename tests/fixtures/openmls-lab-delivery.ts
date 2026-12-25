import type { Pool, PoolClient } from 'pg';
import {
  AccountError,
  base64,
  keys,
  object,
  requireWalletSession,
  uuid,
} from '../../src/shared/account/index.ts';
import type { AccountSession } from '../../src/shared/account/index.ts';
import {
  canonical,
  digest,
  eventHash,
  fingerprint,
} from '../../src/shared/devices/index.ts';
import type { PilotSignatureVerifier } from '../../src/shared/openmls-pilot/device-binding.ts';
import {
  conversationScope,
  encodedArchive,
  encodedBytes,
  pilotPublicKeyBytes,
  pilotSignatureBytes,
} from '../../src/shared/openmls-pilot/index.ts';
import type {
  DirectScope,
  PilotPacket,
} from '../../src/shared/openmls-pilot/index.ts';
import type {
  ContactAuthority,
  ContactStore,
  DeviceStore,
} from '../../src/server/database/index.ts';
import { PilotStore } from '../../src/server/openmls-pilot/store.ts';
import type { StoredCapsule } from '../../src/server/openmls-pilot/store.ts';

/** The first laboratory delivery format; the product never publishes it. */
export interface PilotPublication {
  packet: PilotPacket;
  senderDirectory: string;
  recipientDirectory: string;
}

function scopeFrom(input: unknown): DirectScope {
  const { recipientDevice, ...conversation } = object(input);
  return {
    ...conversationScope(conversation),
    recipientDevice: uuid(recipientDevice),
  };
}

export function pilotPacket(input: unknown): PilotPacket {
  const data = object(input);
  keys(data, ['scope', 'welcome', 'message', 'archive']);
  const scope = scopeFrom(data['scope']);
  return {
    scope,
    welcome:
      data['welcome'] === null
        ? null
        : encodedBytes(data['welcome'], 48 * 1024),
    message: encodedBytes(data['message'], 48 * 1024),
    archive: encodedArchive(data['archive'], scope),
  };
}

export function pilotPublication(input: unknown): PilotPublication {
  const data = object(input);
  keys(data, ['packet', 'senderDirectory', 'recipientDirectory']);
  return {
    packet: pilotPacket(data['packet']),
    senderDirectory: fingerprint(data['senderDirectory']),
    recipientDirectory: fingerprint(data['recipientDirectory']),
  };
}

export function deliveryStatement(hash: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(
    canonical(['0xDMme experimental delivery v1', hash]),
  );
}

export function pilotPublicationHash(
  publication: PilotPublication,
): Promise<string> {
  return digest(canonical(publication));
}

interface DeliveryRow {
  sender: string;
  hash: string;
  received: boolean;
}

type PilotContacts = Pick<
  ContactStore,
  'withMessageParticipants' | 'messageDeliveryAllowed'
>;
type PilotDevices = Pick<DeviceStore, 'currentInTransaction'>;

/** Accounts and devices of the first laboratory format, without the wallet and
 * device proofs that the product requires. */
export class LabRoster extends PilotStore {
  private readonly database: Pool;

  constructor(pool: Pool) {
    super(pool);
    this.database = pool;
  }

  async provision(input: {
    session: AccountSession;
    capsule: StoredCapsule;
    signingKey: string;
  }): Promise<void> {
    const { session, capsule, signingKey } = input;
    if (capsule.reference.accountId !== session.accountId)
      throw new Error('Synthetic account mismatch.');
    await this.database.query(
      `
      WITH enrolled AS (
        INSERT INTO hash_talk.protected_accounts (account_id, capsule) VALUES ($1, $2) RETURNING account_id
      )
      INSERT INTO hash_talk.protected_devices (account_id, device_id, signing_key)
      SELECT account_id, $3, $4 FROM enrolled
    `,
      [session.accountId, capsule, session.deviceId, signingKey],
    );
  }

  async assertDeliveryDevices(
    client: PoolClient,
    scope: DirectScope,
    senderKey: string,
  ): Promise<void> {
    const result = await client.query(
      `
      SELECT 1 FROM hash_talk.protected_devices AS sender CROSS JOIN hash_talk.protected_devices AS recipient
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
}

class LabDeliveryStore {
  private readonly pool: Pool;
  private readonly contacts: PilotContacts;
  private readonly devices: PilotDevices;
  private readonly roster: LabRoster;

  constructor(input: {
    pool: Pool;
    contacts: PilotContacts;
    devices: PilotDevices;
    roster: LabRoster;
  }) {
    this.pool = input.pool;
    this.contacts = input.contacts;
    this.devices = input.devices;
    this.roster = input.roster;
  }

  async publish(input: {
    authority: ContactAuthority;
    publication: PilotPublication;
    hash: string;
    senderKey: string;
  }): Promise<void> {
    const { authority, publication, hash, senderKey } = input;
    const { packet } = publication;
    const { id, senderAccount, recipientAccount, recipientDevice } =
      packet.scope;
    await this.contacts.withMessageParticipants(
      authority,
      () => Promise.resolve(recipientAccount),
      async (client) => {
        if (await this.accepted(client, { id, senderAccount, hash })) return;
        if (
          !(await this.contacts.messageDeliveryAllowed(
            client,
            senderAccount,
            recipientAccount,
          ))
        ) {
          throw new AccountError(
            404,
            'Contact unavailable for this operation.',
          );
        }
        const recipient = await this.devices.currentInTransaction(
          client,
          recipientAccount,
        );
        if (
          !recipient.devices.some((device) => device.id === recipientDevice) ||
          (await eventHash(recipient)) !== publication.recipientDirectory
        ) {
          throw new AccountError(
            409,
            'Recipient devices changed during sending.',
            'stale-send-material',
          );
        }
        await this.roster.assertDeliveryDevices(
          client,
          packet.scope,
          senderKey,
        );
        await this.insert(client, packet, hash);
      },
    );
  }

  private async accepted(
    client: PoolClient,
    input: { id: string; senderAccount: string; hash: string },
  ): Promise<boolean> {
    const existing = await client.query<{ sender: string; hash: string }>(
      'SELECT sender, hash FROM openmls_lab.deliveries WHERE id = $1',
      [input.id],
    );
    const row = existing.rows[0];
    if (!row) return false;
    if (row.sender !== input.senderAccount || row.hash !== input.hash) {
      throw new AccountError(
        409,
        'Experimental message identifier already used.',
      );
    }
    return true;
  }

  private async insert(
    client: PoolClient,
    packet: PilotPacket,
    hash: string,
  ): Promise<void> {
    const { id, senderAccount, recipientAccount, recipientDevice } =
      packet.scope;
    const result = await client.query(
      `
      INSERT INTO openmls_lab.deliveries (id, sender, recipient, recipient_device, hash, packet)
      VALUES ($1, $2, $3, $4, $5, $6)
      ON CONFLICT (id) DO NOTHING
    `,
      [id, senderAccount, recipientAccount, recipientDevice, hash, packet],
    );
    if (
      !result.rowCount &&
      !(await this.accepted(client, { id, senderAccount, hash }))
    )
      throw new AccountError(403, 'Experimental delivery is unauthorized.');
  }

  async delivery(
    authority: ContactAuthority,
    id: string,
  ): Promise<PilotPacket> {
    return this.withRecipient(authority, id, async (client, row) => {
      if (
        !row.received &&
        !(await this.contacts.messageDeliveryAllowed(
          client,
          authority.session.accountId,
          row.sender,
        ))
      ) {
        throw new AccountError(
          423,
          'Delivery suspended. Renewed consent is required.',
        );
      }
      const result = await client.query<{ packet: PilotPacket }>(
        'SELECT packet FROM openmls_lab.deliveries WHERE id = $1',
        [id],
      );
      const packet = result.rows[0]?.packet;
      if (!packet)
        throw new AccountError(404, 'Experimental delivery is unavailable.');
      return packet;
    });
  }

  async acknowledge(
    authority: ContactAuthority,
    id: string,
    hash: string,
  ): Promise<void> {
    await this.withRecipient(authority, id, async (client, row) => {
      if (hash !== row.hash)
        throw new AccountError(
          409,
          'Experimental receipt differs from its delivery.',
        );
      await client.query(
        'UPDATE openmls_lab.deliveries SET received = true WHERE id = $1 AND NOT received',
        [id],
      );
    });
  }

  private async withRecipient<T>(
    authority: ContactAuthority,
    id: string,
    work: (client: PoolClient, row: DeliveryRow) => Promise<T>,
  ): Promise<T> {
    const { session } = authority;
    return this.contacts.withMessageParticipants(
      authority,
      async (client) =>
        (await this.recipientRecord(client, session, id)).sender,
      async (client, participants) => {
        const row = await this.recipientRecord(client, session, id);
        if (!participants.includes(row.sender))
          throw new AccountError(404, 'Experimental delivery is unavailable.');
        return work(client, row);
      },
    );
  }

  private async recipientRecord(
    client: PoolClient,
    session: AccountSession,
    id: string,
  ): Promise<DeliveryRow> {
    const result = await client.query<DeliveryRow>(
      `
      SELECT sender, hash, received FROM openmls_lab.deliveries
      WHERE id = $1 AND recipient = $2 AND recipient_device = $3
    `,
      [id, session.accountId, session.deviceId],
    );
    const row = result.rows[0];
    if (!row)
      throw new AccountError(404, 'Experimental delivery is unavailable.');
    return row;
  }

  async archive(
    accountId: string,
    id: string,
  ): Promise<Pick<PilotPacket, 'scope' | 'archive'>> {
    const result = await this.pool.query<
      Pick<PilotPacket, 'scope' | 'archive'>
    >(
      `
      SELECT packet->'scope' AS scope, packet->'archive' AS archive
      FROM openmls_lab.deliveries
      WHERE id = $1 AND (
        (recipient = $2 AND received) OR
        (sender = $2 AND packet->'archive'->>'version' = '2')
      )
    `,
      [id, accountId],
    );
    if (!result.rows[0])
      throw new AccountError(404, 'Experimental archive is unavailable.');
    return result.rows[0];
  }
}

type Operate = (session: AccountSession, input: unknown) => Promise<unknown>;

/** Adds the first laboratory format to the product operations, in a schema of
 * its own, so the library regression keeps covering it over HTTP. */
export async function openLabDelivery(input: {
  pool: Pool;
  contacts: PilotContacts;
  devices: PilotDevices;
  roster: LabRoster;
  verify: PilotSignatureVerifier;
  operate: Operate;
}): Promise<Operate> {
  const { pool, contacts, devices, roster, verify, operate } = input;
  await pool.query(`
    CREATE SCHEMA openmls_lab;
    CREATE TABLE openmls_lab.deliveries (
      id uuid PRIMARY KEY,
      sender uuid NOT NULL REFERENCES hash_talk.protected_accounts (account_id),
      recipient uuid NOT NULL REFERENCES hash_talk.protected_accounts (account_id),
      recipient_device uuid NOT NULL,
      hash text NOT NULL,
      packet jsonb NOT NULL,
      received boolean NOT NULL DEFAULT false
    );
  `);
  const delivery = new LabDeliveryStore({ pool, contacts, devices, roster });
  return async (session, value) => {
    const data = object(value);
    switch (data['operation']) {
      case 'publish':
        return publish({ delivery, roster, verify }, session, data);
      case 'delivery':
        keys(data, ['operation', 'id', 'directory']);
        return delivery.delivery(
          { session, directory: fingerprint(data['directory']) },
          uuid(data['id']),
        );
      case 'acknowledge':
        keys(data, ['operation', 'id', 'directory', 'hash']);
        await delivery.acknowledge(
          { session, directory: fingerprint(data['directory']) },
          uuid(data['id']),
          fingerprint(data['hash']),
        );
        return { status: 'received' };
      case 'archive':
        requireWalletSession(session);
        keys(data, ['operation', 'id']);
        return delivery.archive(session.accountId, uuid(data['id']));
      default:
        return operate(session, value);
    }
  };
}

async function publish(
  services: {
    delivery: LabDeliveryStore;
    roster: LabRoster;
    verify: PilotSignatureVerifier;
  },
  session: AccountSession,
  data: Record<string, unknown>,
): Promise<{ hash: string }> {
  keys(data, ['operation', 'publication', 'signature']);
  const publication = pilotPublication(data['publication']);
  const { scope } = publication.packet;
  if (
    scope.senderAccount !== session.accountId ||
    scope.senderDevice !== session.deviceId
  )
    throw new AccountError(403, 'Experimental sender scope mismatch.');
  const senderKey = await services.roster.deviceKey(session);
  const hash = await pilotPublicationHash(publication);
  if (
    !services.verify(
      base64(senderKey, pilotPublicKeyBytes),
      deliveryStatement(hash),
      base64(data['signature'], pilotSignatureBytes),
    )
  )
    throw new AccountError(403, 'Experimental delivery signature rejected.');
  await services.delivery.publish({
    authority: { session, directory: publication.senderDirectory },
    publication,
    hash,
    senderKey,
  });
  return { hash };
}
