import { readFile } from 'node:fs/promises';
import type { PilotSignatureVerifier } from '../../shared/openmls-pilot/device-binding.ts';
import { databasePool } from '../database/index.ts';
import type { ContentCapacity, Database } from '../database/index.ts';
import type { ObjectStore } from '../object-store/index.ts';
import { createProtectedMessaging } from '../openmls-pilot/index.ts';
import type { ProtectedAccounts } from '../openmls-pilot/index.ts';

export { readMessageProtection } from './configuration.ts';
export { everyAccount } from '../openmls-pilot/index.ts';

/** The published build carries the library, so the server checks signatures
 * with the same bytes that the browsers run. */
const publishedLibrary = new URL('../../../dist/web/', import.meta.url);

async function loadVerifier(library: URL): Promise<PilotSignatureVerifier> {
  const bytes = await readFile(new URL('openmls-pilot.wasm', library)).catch(
    (cause: unknown) => {
      throw new Error('This build does not include message protection.', {
        cause,
      });
    },
  );
  const module = (await import(new URL('openmls-pilot.js', library).href)) as {
    default(input: {
      module_or_path: Uint8Array<ArrayBuffer>;
    }): Promise<unknown>;
    wire_suite(): number;
    verify_identity_signature: PilotSignatureVerifier;
  };
  await module.default({ module_or_path: Uint8Array.from(bytes) });
  if (module.wire_suite() !== 0x0020)
    throw new Error('Message protection requires the reviewed library.');
  return module.verify_identity_signature;
}

/** Turns on protected messaging for the given accounts. The caller owns the
 * database and closes this before it. */
export async function startMessageProtection(input: {
  accounts: ProtectedAccounts;
  connectionString: string;
  capacity: ContentCapacity;
  database: Database;
  objects: Pick<ObjectStore, 'readAttachment'>;
  library?: URL;
}) {
  const { accounts, connectionString, capacity, database, objects } = input;
  const verify = await loadVerifier(input.library ?? publishedLibrary);
  const pool = databasePool({ connectionString, capacity, max: 2 });
  pool.on('error', () => {
    process.stderr.write('Message protection database connection lost.\n');
  });
  return {
    accounts,
    operate: createProtectedMessaging({
      accounts,
      pool,
      verify,
      contacts: database.contacts,
      devices: database.devices,
      groups: database.groups,
      groupMessages: database.groupMessages,
      viewOnce: database.viewOnce,
      daily: database.daily,
      status: database.statuses,
      messages: database.messages,
      backups: database.backups,
      social: {
        dms: database.socialDm,
        crypto: database.socialCrypto,
        history: database.socialHistory,
        media: database.socialMedia,
      },
      media: { store: database.attachments, objects },
    }),
    close: () => pool.end(),
  };
}
