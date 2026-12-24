import type { PoolClient } from 'pg';
import type { ContactAuthority } from './contacts.ts';

/** Protected direct records participate in the native daily controls and receipt policy. */
export interface ProtectedDailyActivity {
  pushSource: string;
  unread(
    client: PoolClient,
    account: string,
    peers: string[],
  ): Promise<ReadonlyMap<string, number>>;
  dismiss(client: PoolClient, account: string, peer: string): Promise<boolean>;
  read(
    client: PoolClient,
    authority: ContactAuthority,
    peer: string,
    ids: string[],
  ): Promise<{ changed: boolean; shared: boolean }>;
  receipts(
    client: PoolClient,
    account: string,
    ids: string[],
  ): Promise<string[]>;
}
