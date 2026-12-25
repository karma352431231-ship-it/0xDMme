import type { PoolClient } from 'pg';
import { AccountError } from '../../shared/account/index.ts';
import { newVersionRequired } from '../../shared/openmls-pilot/index.ts';
import type {
  StatusEnvelope,
  StatusPacket,
  ProtectedStatusEnvelope,
  ProtectedStatusPacket,
} from '../../shared/status/index.ts';

export interface ProtectedStatusAuthority {
  /** Whether this author publishes only protected stories. */
  appliesTo(author: string): boolean;
  /** The contacts who can receive a protected story. */
  reachable(client: PoolClient, accounts: string[]): Promise<Set<string>>;
  material(client: PoolClient, accounts: string[]): Promise<unknown[]>;
  verifyCut(client: PoolClient, id: string): Promise<void>;
  verifyEnvelopes(
    client: PoolClient,
    envelopes: ProtectedStatusEnvelope[],
  ): Promise<void>;
  verifyPacket(
    client: PoolClient,
    packet: ProtectedStatusPacket,
  ): Promise<void>;
  publisher(
    client: PoolClient,
    packet: ProtectedStatusPacket,
  ): Promise<unknown>;
}

export function protectedEnvelopes(
  envelopes: StatusEnvelope[],
): ProtectedStatusEnvelope[] {
  return envelopes.map((envelope) => {
    if (envelope.version !== 2)
      throw new AccountError(
        409,
        'Protected status recipient format required.',
      );
    return envelope;
  });
}
export function protectedPacket(packet: StatusPacket): ProtectedStatusPacket {
  if (packet.version !== 2) throw new AccountError(409, newVersionRequired);
  return packet;
}
