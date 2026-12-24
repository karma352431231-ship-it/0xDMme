import type { Pool, PoolClient } from 'pg';
import { AccountError } from '../../shared/account/index.ts';
import type { AccountSession } from '../../shared/account/index.ts';
import { eventHash } from '../../shared/devices/index.ts';
import type {
  PilotPacket,
  PilotPublication,
  PilotSuite,
} from '../../shared/openmls-pilot/index.ts';
import type {
  ContactAuthority,
  ContactStore,
  DeviceStore,
} from '../database/index.ts';
import type { PilotStore } from './store.ts';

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

export class PilotDeliveryStore {
  private readonly pool: Pool;
  private readonly contacts: PilotContacts;
  private readonly devices: PilotDevices;
  private readonly roster: Pick<PilotStore, 'assertDeliveryDevices'>;

  constructor(input: {
    pool: Pool;
    contacts: PilotContacts;
    devices: PilotDevices;
    roster: Pick<PilotStore, 'assertDeliveryDevices'>;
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
    writeSuite: PilotSuite;
  }): Promise<void> {
    const { authority, publication, hash, senderKey, writeSuite } = input;
    const { packet } = publication;
    const { id, senderAccount, recipientAccount, recipientDevice } =
      packet.scope;
    await this.contacts.withMessageParticipants(
      authority,
      () => Promise.resolve(recipientAccount),
      async (client) => {
        if (await this.accepted(client, { id, senderAccount, hash })) return;
        if (packet.scope.suite !== writeSuite)
          throw new AccountError(
            409,
            'Experimental write suite is unavailable.',
          );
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
      'SELECT sender, hash FROM openmls_pilot.deliveries WHERE id = $1',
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
      INSERT INTO openmls_pilot.deliveries (id, sender, recipient, recipient_device, hash, packet)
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
        'SELECT packet FROM openmls_pilot.deliveries WHERE id = $1',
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
        'UPDATE openmls_pilot.deliveries SET received = true WHERE id = $1 AND NOT received',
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
      SELECT sender, hash, received FROM openmls_pilot.deliveries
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
      FROM openmls_pilot.deliveries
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
