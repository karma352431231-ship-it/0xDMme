import type { VaultAuthority } from '../vault-authority/index.ts';
import { localDelete, localGet, localPut } from '../message-storage/index.ts';
import { profileCard } from '../message-profile/index.ts';
import type { ProtectedTextView } from '../openmls-pilot/index.ts';
import { sealProfileChunks } from './profile-chunks.ts';

/** The ordinary local card pointer is shared with the previous reader. A
 * protected card is published there only after its signed archive is opened. */
export async function preserveProtectedPeerProfile(
  authority: VaultAuthority,
  peer: string,
  row: ProtectedTextView | undefined,
) {
  const account = authority.session.accountId;
  const pointer = `profile-current:${peer}:false`;
  const old = await localGet<string>(account, pointer);
  const previous = old
    ? await localGet<{ sequence: number; transport?: string }>(
        account,
        `profile:${old}`,
      )
    : null;
  if (!row) {
    if (old && previous?.transport === 'openmls')
      await localDelete(account, pointer);
    return;
  }
  assertPeerProfile(row, peer);
  if (
    !(await isNewProfile(account, peer, row.sequence, previous?.sequence ?? 0))
  )
    return;
  profileCard(JSON.parse(row.text) as unknown);
  const draft = await sealProfileChunks(authority, row.text);
  await localPut(
    account,
    `profile:${row.id}`,
    {
      id: row.id,
      peer,
      own: false,
      sequence: row.sequence,
      hash: row.hash,
      draft,
      transport: 'openmls',
    },
    draft.reduce((total, part) => total + part.bytes.length, 512),
  );
  await localPut(account, pointer, row.id, 512);
}

function assertPeerProfile(row: ProtectedTextView, peer: string): void {
  if (row.kind !== 'profile' || row.own || row.peer !== peer)
    throw new Error('Protected peer profile scope differs.');
}
async function isNewProfile(
  account: string,
  peer: string,
  sequence: number,
  previous: number,
): Promise<boolean> {
  if (previous >= sequence) return false;
  const removed = await localGet<number>(
    account,
    `profile-tombstone:${peer}:false`,
  );
  return removed === null || removed < sequence;
}
