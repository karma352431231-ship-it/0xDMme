import type { PoolClient } from 'pg';
import {
  AccountError,
  base64,
  keys,
  uuid,
} from '../../shared/account/index.ts';
import type { AccountSession } from '../../shared/account/index.ts';
import { digest, eventHash, fingerprint } from '../../shared/devices/index.ts';
import type { ArchiveAccess } from '../../shared/openmls-pilot/archive-access.ts';
import type { PilotSignatureVerifier } from '../../shared/openmls-pilot/device-binding.ts';
import {
  pilotPublicKeyBytes,
  pilotSignatureBytes,
} from '../../shared/openmls-pilot/index.ts';
import {
  linkHistoryGrant,
  linkHistoryStatement,
} from '../../shared/openmls-pilot/link-history.ts';
import type { LinkHistoryGrant } from '../../shared/openmls-pilot/link-history.ts';
import type {
  ContactAuthority,
  ContactStore,
  DeviceStore,
  MessageStore,
} from '../database/index.ts';

export interface LinkHistoryDependencies {
  contacts: ContactStore;
  devices: DeviceStore;
  quota: Pick<MessageStore, 'assertProtectedQuota'>;
  verify: PilotSignatureVerifier;
}
export interface LinkTarget {
  access: ArchiveAccess;
  linkDirectory: string;
  sourceKey: string;
}
export async function linkedHistoryTarget(
  dependencies: LinkHistoryDependencies,
  client: PoolClient,
  session: AccountSession,
  device: string,
): Promise<LinkTarget> {
  const { accountId, deviceId } = session;
  const event = await dependencies.devices.firstAuthorizationInTransaction(
    client,
    accountId,
    device,
  );
  const current = await dependencies.devices.currentInTransaction(
    client,
    accountId,
  );
  if (
    !event ||
    event.kind !== 'link' ||
    event.signer !== deviceId ||
    !current.devices.some(({ id }) => id === device)
  )
    throw new AccountError(
      403,
      'Linked history target is not authorized by this device.',
    );
  const { rows } = await client.query<{
    device_id: string;
    record: ArchiveAccess;
  }>(
    'SELECT device_id,record FROM openmls_pilot.archive_access WHERE account_id=$1 AND device_id=ANY($2::uuid[])',
    [accountId, [deviceId, device]],
  );
  const access = rows.find((row) => row.device_id === device)?.record;
  const sourceKey = rows.find((row) => row.device_id === deviceId)?.record.body
    .signingKey;
  if (!access || !sourceKey)
    throw new AccountError(404, 'Linked device messaging keys are not ready.');
  return { access, sourceKey, linkDirectory: await eventHash(event) };
}
function afterCursor(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{1,16}$/u.test(value))
    throw new AccountError(400, 'Linked history cursor unavailable.');
  return value;
}
async function listPage(
  dependencies: LinkHistoryDependencies,
  client: PoolClient,
  session: AccountSession,
  input: { device: string; after: string },
) {
  await linkedHistoryTarget(dependencies, client, session, input.device);
  const { rows } = await client.query<{
    id: string;
    hash: string;
    sequence: string;
    peer: string;
    own: boolean;
    received: boolean;
    manifest: unknown;
    archive: unknown;
    envelope: string | null;
    link_proof: unknown;
  }>(
    `SELECT m.id,m.hash,m.sequence::text,CASE WHEN m.sender=$1 THEN m.recipient ELSE m.sender END AS peer,m.sender=$1 AS own,EXISTS(SELECT 1 FROM openmls_pilot.protected_grants g WHERE g.message_id=m.id AND g.account_id=$1 AND g.received) AS received,m.copy->'manifest' AS manifest,m.copy->'archive' AS archive,source.envelope,source.link_proof FROM openmls_pilot.protected_deliveries m LEFT JOIN openmls_pilot.protected_grants source ON source.message_id=m.id AND source.account_id=$1 AND source.device_id=$2 WHERE (m.sender=$1 OR m.recipient=$1) AND m.sequence>$3 AND m.deletion IS NULL AND NOT EXISTS(SELECT 1 FROM hash_talk.personal_removals r WHERE account_id=$1 AND kind='message' AND (r.id=m.id OR r.id::text=m.copy->'manifest'->'relation'->>'id')) AND NOT EXISTS(SELECT 1 FROM openmls_pilot.protected_grants g WHERE g.message_id=m.id AND g.account_id=$1 AND g.device_id=$4) ORDER BY m.sequence LIMIT 16`,
    [session.accountId, session.deviceId, input.after, input.device],
  );
  const peers = [...new Set(rows.map(({ peer }) => peer))];
  const allowed = peers.length
    ? await dependencies.contacts.messageDeliveryBatch(
        client,
        session.accountId,
        peers,
      )
    : new Set<string>();
  return {
    items: rows
      .filter(({ own, received, peer }) => own || received || allowed.has(peer))
      .map(({ id, hash, manifest, archive, envelope, link_proof }) => ({
        id,
        hash,
        manifest,
        archive,
        envelope,
        link_proof,
      })),
    next: rows.length === 16 ? rows.at(-1)!.sequence : null,
  };
}
async function verifyGrant(
  dependencies: LinkHistoryDependencies,
  session: AccountSession,
  link: LinkTarget,
  grant: LinkHistoryGrant,
) {
  const { body, envelope, signature } = grant;
  if (
    body.accountId !== session.accountId ||
    body.sourceDevice !== session.deviceId ||
    body.targetDevice !== link.access.body.deviceId ||
    body.linkDirectory !== link.linkDirectory ||
    body.keyHash !== (await digest(link.access.body.archiveKey)) ||
    body.envelopeHash !== (await digest(envelope))
  )
    throw new AccountError(409, 'Linked history grant authority changed.');
  if (
    !dependencies.verify(
      base64(link.sourceKey, pilotPublicKeyBytes),
      linkHistoryStatement(body),
      base64(signature, pilotSignatureBytes),
    )
  )
    throw new AccountError(403, 'Linked history grant signature rejected.');
}
async function writeGrant(
  dependencies: LinkHistoryDependencies,
  client: PoolClient,
  session: AccountSession,
  grant: LinkHistoryGrant,
) {
  const { body, envelope, signature } = grant;
  const { rows } = await client.query<{
    hash: string;
    sender: string;
    recipient: string;
    received: boolean;
  }>(
    `SELECT m.hash,m.sender,m.recipient,EXISTS(SELECT 1 FROM openmls_pilot.protected_grants g WHERE g.message_id=m.id AND g.account_id=$2 AND g.received) AS received FROM openmls_pilot.protected_deliveries m WHERE m.id=$1 AND (sender=$2 OR recipient=$2) AND deletion IS NULL AND NOT EXISTS(SELECT 1 FROM hash_talk.personal_removals r WHERE account_id=$2 AND kind='message' AND (r.id=m.id OR r.id::text=m.copy->'manifest'->'relation'->>'id')) FOR UPDATE`,
    [body.message, session.accountId],
  );
  const row = rows[0];
  if (!row || row.hash !== body.messageHash)
    throw new AccountError(409, 'Linked history message changed.');
  if (
    row.recipient === session.accountId &&
    !row.received &&
    !(await dependencies.contacts.messageDeliveryAllowed(
      client,
      row.sender,
      row.recipient,
    ))
  )
    throw new AccountError(423, 'Linked history delivery suspended.');
  const proof = JSON.stringify({ body, signature });
  const inserted = await client.query<{ charge: number }>(
    `INSERT INTO openmls_pilot.protected_grants(message_id,account_id,device_id,envelope,link_proof) VALUES($1,$2,$3,$4,$5::jsonb) ON CONFLICT DO NOTHING RETURNING octet_length(link_proof::text)+octet_length(envelope)+256 AS charge`,
    [body.message, body.accountId, body.targetDevice, envelope, proof],
  );
  if (!inserted.rowCount) return false;
  await client.query(
    `UPDATE openmls_pilot.protected_deliveries SET charge=charge+$3,sender_charge=sender_charge+CASE WHEN sender=$2 THEN $3 ELSE 0 END,recipient_charge=recipient_charge+CASE WHEN recipient=$2 THEN $3 ELSE 0 END WHERE id=$1`,
    [body.message, body.accountId, inserted.rows[0]!.charge],
  );
  return true;
}
async function publishGrants(
  dependencies: LinkHistoryDependencies,
  authority: ContactAuthority,
  device: string,
  grants: LinkHistoryGrant[],
) {
  const account = authority.session.accountId;
  return dependencies.contacts.withMessageParticipants(
    authority,
    async (client) => {
      const { rows } = await client.query<{
        sender: string;
        recipient: string;
      }>(
        'SELECT sender,recipient FROM openmls_pilot.protected_deliveries WHERE id=ANY($1::uuid[]) AND (sender=$2 OR recipient=$2)',
        [grants.map(({ body }) => body.message), account],
      );
      return rows.flatMap(({ sender, recipient }) => [sender, recipient]);
    },
    async (client) => {
      const link = await linkedHistoryTarget(
        dependencies,
        client,
        authority.session,
        device,
      );
      let changed = false;
      for (const grant of grants) {
        await verifyGrant(dependencies, authority.session, link, grant);
        changed =
          (await writeGrant(dependencies, client, authority.session, grant)) ||
          changed;
      }
      if (changed)
        await dependencies.quota.assertProtectedQuota(client, account, account);
      return { status: 'saved' };
    },
  );
}
export function createLinkHistoryOperations(
  dependencies: LinkHistoryDependencies,
) {
  return (session: AccountSession, data: Record<string, unknown>) => {
    const authority = { session, directory: fingerprint(data['directory']) };
    const device = uuid(data['device']);
    switch (data['operation']) {
      case 'protected-link-material':
        keys(data, ['operation', 'directory', 'device']);
        return dependencies.contacts.withMessageRead(
          authority,
          async (client) => {
            const { access, linkDirectory } = await linkedHistoryTarget(
              dependencies,
              client,
              session,
              device,
            );
            return { access, linkDirectory };
          },
        );
      case 'protected-link-page':
        keys(data, ['operation', 'directory', 'device', 'after']);
        return dependencies.contacts.withMessageRead(authority, (client) =>
          listPage(dependencies, client, session, {
            device,
            after: afterCursor(data['after']),
          }),
        );
      case 'protected-link-publish': {
        keys(data, ['operation', 'directory', 'device', 'grants']);
        const raw = data['grants'];
        if (!Array.isArray(raw) || raw.length < 1 || raw.length > 16)
          throw new AccountError(400, 'Invalid linked history batch.');
        return publishGrants(
          dependencies,
          authority,
          device,
          raw.map(linkHistoryGrant),
        );
      }
      default:
        throw new AccountError(404, 'Linked history operation unavailable.');
    }
  };
}
export function isLinkHistoryOperation(operation: unknown): boolean {
  return [
    'protected-link-material',
    'protected-link-page',
    'protected-link-publish',
  ].includes(String(operation));
}
