import { AccountError, keys, uuid } from '../../shared/account/index.ts';
import type { AccountSession } from '../../shared/account/index.ts';
import type { PoolClient } from 'pg';
import { fingerprint, verify } from '../../shared/devices/index.ts';
import { messageBody, messageProof } from '../../shared/messages/index.ts';
import type { MessageProof } from '../../shared/messages/index.ts';
import { integer } from '../../shared/vault/index.ts';
import { removeProtectedDirectOnce } from '../database/index.ts';
import type {
  AttachmentStore,
  ContactStore,
  DeviceStore,
} from '../database/index.ts';

const operation = 'delete-protected';

type AttachmentRemoval = Pick<AttachmentStore, 'markAcceptedForDeletion'>;

export async function discardProtectedCopies(
  client: PoolClient,
  target: { id: string; sender: string; recipient: string; hash: string },
  proof: MessageProof,
  attachments: AttachmentRemoval | undefined,
): Promise<boolean> {
  const { id, sender, recipient, hash } = target;
  const { rows } = await client.query<{
    hash: string;
    removed: boolean;
    media: boolean;
    once: boolean;
  }>(
    `SELECT hash, deletion IS NOT NULL AS removed, copy ? 'media' AS media, copy->'manifest' ? 'viewOnceHash' AS once
     FROM openmls_pilot.protected_deliveries
     WHERE id=$1 AND sender=$2 AND recipient=$3 FOR UPDATE`,
    [id, sender, recipient],
  );
  const row = rows[0];
  if (!row) throw new AccountError(404, 'Own message unavailable.');
  if (row.hash !== hash)
    throw new AccountError(409, 'Deletion content does not match.');
  if (row.removed) return false;
  if (row.media) {
    if (!attachments)
      throw new AccountError(503, 'Protected attachment storage unavailable.');
    await attachments.markAcceptedForDeletion(client, {
      id,
      sender,
      recipient,
    });
  }
  if (row.once) await removeProtectedDirectOnce(client, target);
  await client.query(
    `WITH removed AS (UPDATE openmls_pilot.protected_deliveries SET copy='{}'::jsonb, deletion=$2,charge=512,sender_charge=0,recipient_charge=0
     WHERE id=$1 OR (copy->'manifest' ? 'relation' AND copy->'manifest'->'relation'->>'id'=$1::text) RETURNING id)
     DELETE FROM openmls_pilot.protected_grants WHERE message_id IN (SELECT id FROM removed)`,
    [id, proof],
  );
  return true;
}

export function createProtectedRemoval({
  contacts,
  devices,
  attachments,
}: {
  contacts: Pick<ContactStore, 'withMessageParticipants' | 'removed'>;
  devices: Pick<DeviceStore, 'currentInTransaction'>;
  attachments?: AttachmentRemoval | undefined;
}) {
  return async (session: AccountSession, data: Record<string, unknown>) => {
    keys(data, ['operation', 'proof']);
    const proof = messageProof(data['proof']);
    keys(proof.payload, ['id', 'hash', 'revision']);
    const id = uuid(proof.payload['id']);
    const hash = fingerprint(proof.payload['hash']);
    const revision = integer(proof.payload['revision'], 128);
    const sender = session.accountId;
    await contacts.withMessageParticipants(
      { session, directory: proof.directory },
      async (client) => {
        const { rows } = await client.query<{ recipient: string }>(
          'SELECT recipient FROM openmls_pilot.protected_deliveries WHERE id=$1 AND sender=$2',
          [id, sender],
        );
        if (!rows[0]) throw new AccountError(404, 'Own message unavailable.');
        return rows[0].recipient;
      },
      async (client, participants) => {
        const current = await devices.currentInTransaction(client, sender);
        const signer = current.devices.find(
          ({ id }) => id === session.deviceId,
        );
        if (!signer || proof.deviceId !== session.deviceId)
          throw new AccountError(403, 'Device has no current authorization.');
        if (revision !== current.revision)
          throw new AccountError(409, 'Deletion authority does not match.');
        await verify(
          signer.signing,
          proof.signature,
          messageBody(sender, session.deviceId, operation, proof),
        );
        const recipient = participants.find((account) => account !== sender);
        if (!recipient) throw new AccountError(404, 'Own message unavailable.');
        if (
          await discardProtectedCopies(
            client,
            { id, sender, recipient, hash },
            proof,
            attachments,
          )
        )
          contacts.removed(client, [sender, recipient], 'private-messages');
      },
    );
    return { status: 'saved' };
  };
}
