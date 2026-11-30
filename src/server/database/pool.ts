import pg from 'pg';
import type { ContentCapacity } from './content-capacity.ts';

export const communityUploadConnections = 4;

export function databasePool(input: {
  connectionString: string;
  capacity: ContentCapacity;
  max: number;
}): pg.Pool {
  return new pg.Pool({
    connectionString: input.connectionString,
    ...(typeof input.capacity === 'number'
      ? {}
      : { options: '-c hash_talk.storage_capacity_mode=volume' }),
    max: input.max,
    connectionTimeoutMillis: 3_000,
    idleTimeoutMillis: 10_000,
    query_timeout: 5_000,
    statement_timeout: 4_000,
    lock_timeout: 1_000,
    idle_in_transaction_session_timeout: 2_000,
    application_name: 'hash-talk',
  });
}
