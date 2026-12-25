import type { PoolClient } from 'pg';
import { AccountError, base64 } from '../../shared/account/index.ts';
import { digest } from '../../shared/devices/index.ts';
import { archiveAccess } from '../../shared/openmls-pilot/archive-access.ts';
import type { ArchiveAccess } from '../../shared/openmls-pilot/archive-access.ts';
import {
  pilotPublicKeyBytes,
  pilotSignatureBytes,
} from '../../shared/openmls-pilot/index.ts';
import type { PilotSignatureVerifier } from '../../shared/openmls-pilot/device-binding.ts';
import { protectedStatusStatement } from '../../shared/status/index.ts';
import type {
  ProtectedStatusPacket,
  ProtectedStatusEnvelope,
} from '../../shared/status/index.ts';
import type { ProtectedStatusAuthority } from '../database/index.ts';
import {
  accountsWithRecovery,
  readyArchiveMaterial,
} from './archive-material.ts';
import type { ProtectedAccounts } from './protected-accounts.ts';

const stale = () =>
  new AccountError(
    409,
    'Protected status authority changed.',
    'stale-send-material',
  );

async function publisher(
  client: PoolClient,
  input: { author: string; deviceId: string },
): Promise<ArchiveAccess> {
  const { rows } = await client.query<{ record: unknown }>(
    'SELECT record FROM hash_talk.protected_archive_access WHERE account_id=$1 AND device_id=$2',
    [input.author, input.deviceId],
  );
  if (!rows[0]) throw stale();
  return archiveAccess(rows[0].record);
}
function verifyProof(
  verify: PilotSignatureVerifier,
  access: ArchiveAccess,
  input: ProtectedStatusPacket | ProtectedStatusEnvelope,
) {
  if (
    !verify(
      base64(access.body.signingKey, pilotPublicKeyBytes),
      protectedStatusStatement(input),
      base64(input.pqSignature, pilotSignatureBytes),
    )
  )
    throw new AccountError(400, 'Invalid protected status proof.');
}
async function validateRecipient(
  envelope: ProtectedStatusEnvelope,
  material: Awaited<ReturnType<typeof readyArchiveMaterial>>[number],
  directory: { head: string; revision: number },
) {
  if (
    envelope.recipient.directory !== directory.head ||
    envelope.recipient.authorityRevision !== directory.revision
  )
    throw stale();
  const expected = new Map<string | null, string>([
    [null, await digest(material.recovery.reference.archiveKey)],
  ]);
  for (const record of material.accesses)
    expected.set(record.body.deviceId, await digest(record.body.archiveKey));
  for (const grant of envelope.recipient.grants.grants) {
    if (expected.get(grant.deviceId) !== grant.keyHash) throw stale();
    expected.delete(grant.deviceId);
  }
  if (expected.size) throw stale();
}
export function createProtectedStatusAuthority(
  verify: PilotSignatureVerifier,
  accounts: ProtectedAccounts,
): ProtectedStatusAuthority {
  return {
    appliesTo: (author) => accounts.includes(author),
    reachable: (client, contacts) =>
      accountsWithRecovery(
        client,
        contacts.filter((contact) => accounts.includes(contact)),
      ),
    material: readyArchiveMaterial,
    publisher,
    async verifyPacket(client, packet) {
      verifyProof(verify, await publisher(client, packet), packet);
    },
    async verifyCut(client, id) {
      // Lock the same account rows used by device-directory commits; the aggregate avoids returning the entire audience to Node.
      await client.query(
        `SELECT count(*) FROM (SELECT a.id FROM hash_talk.accounts a JOIN hash_talk.status_recipients r ON r.account_id=a.id WHERE r.status_id=$1 ORDER BY a.id FOR UPDATE OF a) locked`,
        [id],
      );
      const mismatch = await client.query(
        `SELECT 1 FROM hash_talk.status_recipients r LEFT JOIN hash_talk.device_directories d ON d.account_id=r.account_id WHERE r.status_id=$1 AND (r.envelope->>'version' IS DISTINCT FROM '2' OR d.head IS DISTINCT FROM r.envelope->'recipient'->>'directory' OR d.revision::text IS DISTINCT FROM r.envelope->'recipient'->>'authorityRevision') LIMIT 1`,
        [id],
      );
      if (mismatch.rowCount) throw stale();
    },
    async verifyEnvelopes(client, envelopes) {
      const first = envelopes[0];
      if (!first) throw stale();
      const access = await publisher(client, first);
      const materials = await readyArchiveMaterial(
        client,
        envelopes.map(({ recipient }) => recipient.accountId),
      );
      const { rows } = await client.query<{
        account_id: string;
        head: string;
        revision: number;
      }>(
        'SELECT account_id,head,revision FROM hash_talk.device_directories WHERE account_id=ANY($1::uuid[])',
        [materials.map(({ accountId }) => accountId)],
      );
      const directories = new Map(rows.map((row) => [row.account_id, row]));
      for (const envelope of envelopes) {
        verifyProof(verify, access, envelope);
        const material = materials.find(
          ({ accountId }) => accountId === envelope.recipient.accountId,
        );
        const directory = directories.get(envelope.recipient.accountId);
        if (!material || !directory) throw stale();
        await validateRecipient(envelope, material, directory);
      }
    },
  };
}
