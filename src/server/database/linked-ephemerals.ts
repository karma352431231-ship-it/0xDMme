import type { PoolClient } from 'pg';
import type {
  LinkedEphemeralGrant,
  LinkedEphemeralKind,
} from '../../shared/openmls-pilot/ephemeral-link.ts';
import type { ArchiveAccess } from '../../shared/openmls-pilot/archive-access.ts';
export interface LinkedEphemeralCopy {
  grant: LinkedEphemeralGrant;
  source: ArchiveAccess;
}
export type LinkedEphemeralLookup = (
  client: Pick<PoolClient, 'query'>,
  input: {
    kind: LinkedEphemeralKind;
    id: string;
    accountId: string;
    deviceId: string;
  },
) => Promise<LinkedEphemeralCopy | null>;
