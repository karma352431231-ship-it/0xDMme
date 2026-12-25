import type { ContentCapacity, Database } from '../database/index.ts';
import {
  everyAccount,
  startMessageProtection,
} from '../message-protection/index.ts';
import type { ObjectStore } from '../object-store/index.ts';

/** The phone lab protects every account, only in its own local database. */
export async function openMobileRecoveryLab(input: {
  enabled: boolean;
  connectionString: string;
  capacity: ContentCapacity;
  database: Database;
  objects: Pick<ObjectStore, 'readAttachment'>;
}) {
  const { enabled, ...services } = input;
  if (!enabled) return undefined;
  const url = new URL(services.connectionString);
  if (
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    !/^\/hash_talk_test_openmls_recovery_[a-z0-9_]+$/u.test(url.pathname) ||
    url.searchParams.has('host')
  )
    throw new Error(
      'The mobile recovery lab requires a dedicated local test database.',
    );
  return startMessageProtection({ ...services, accounts: everyAccount });
}
