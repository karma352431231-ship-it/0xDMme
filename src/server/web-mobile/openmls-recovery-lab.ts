import { readFile } from 'node:fs/promises';
import { AccountError } from '../../shared/account/index.ts';
import { draft08PilotSuite } from '../../shared/openmls-pilot/index.ts';
import type { PilotSignatureVerifier } from '../../shared/openmls-pilot/device-binding.ts';
import type { Database } from '../database/index.ts';
import { databasePool } from '../database/index.ts';
import type { ObjectStore } from '../object-store/index.ts';
import { openRecoveryPilot } from '../openmls-pilot/index.ts';

async function loadVerifier(): Promise<PilotSignatureVerifier> {
  const assets = new URL(
    '../../../.local/openmls-pilot/assets/',
    import.meta.url,
  );
  const module = (await import(new URL('openmls-pilot.js', assets).href)) as {
    default(input: {
      module_or_path: Uint8Array<ArrayBuffer>;
    }): Promise<unknown>;
    wire_suite(): number;
    verify_identity_signature: PilotSignatureVerifier;
  };
  await module.default({
    module_or_path: Uint8Array.from(
      await readFile(new URL('openmls-pilot_bg.wasm', assets)),
    ),
  });
  if (module.wire_suite() !== 0x0020)
    throw new Error('The mobile recovery lab requires the draft-08 WASM.');
  return module.verify_identity_signature;
}

export async function openMobileRecoveryLab({
  enabled,
  connectionString,
  database,
  objects,
}: {
  enabled: boolean;
  connectionString: string;
  database: Pick<
    Database,
    | 'contacts'
    | 'devices'
    | 'attachments'
    | 'groups'
    | 'groupMessages'
    | 'viewOnce'
    | 'daily'
    | 'statuses'
    | 'messages'
    | 'backups'
    | 'socialDm'
    | 'socialCrypto'
    | 'socialHistory'
    | 'socialMedia'
  >;
  objects?: Pick<ObjectStore, 'readAttachment'>;
}) {
  if (!enabled) return undefined;
  const url = new URL(connectionString);
  if (
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    !/^\/hash_talk_test_openmls_recovery_[a-z0-9_]+$/u.test(url.pathname) ||
    url.searchParams.has('host')
  )
    throw new Error(
      'The mobile recovery lab requires a dedicated local test database.',
    );
  const pool = databasePool({ connectionString, capacity: 1, max: 2 });
  try {
    const verify = await loadVerifier();
    const { contacts, devices } = database;
    return {
      close: () => pool.end(),
      operate: await openRecoveryPilot({
        pool,
        contacts,
        devices,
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
        writeSuite: draft08PilotSuite,
        verify,
        ...(objects ? { media: { store: database.attachments, objects } } : {}),
      }),
    };
  } catch (error: unknown) {
    await pool.end();
    if (error instanceof Error) throw error;
    throw new AccountError(503, 'The mobile recovery lab is unavailable.');
  }
}
