import { base64, object } from '../../shared/account/index.ts';
import { archiveAccess } from '../../shared/openmls-pilot/archive-access.ts';
import {
  linkHistoryGrant,
  linkHistoryStatement,
} from '../../shared/openmls-pilot/link-history.ts';
import type { ProtectedPublication } from '../../shared/openmls-pilot/protected-delivery.ts';
import type { VaultAuthority } from '../vault-authority/index.ts';
import type { Bytes, OpenMlsBindings } from './bindings.ts';
import { openArchiveForDevice } from './archive.ts';
import { verifyLinkedGrant } from './link-grant-verification.ts';
import { verifyProtectedCopy } from './protected-delivery.ts';
import { decodePilotArchive } from './transport.ts';

export async function openLinkedHistory(input: {
  runtime: OpenMlsBindings;
  authority: VaultAuthority;
  seed: Bytes;
  senderKey: Bytes;
  copy: Pick<
    ProtectedPublication,
    'manifest' | 'archive' | 'signature' | 'media' | 'body'
  >;
  entry: Record<string, unknown>;
}): Promise<{ text: string; hash: string }> {
  const { runtime, authority, seed, senderKey, copy, entry } = input;
  const grant = linkHistoryGrant({
    ...object(entry['link_proof']),
    envelope: entry['envelope'],
  });
  const source = archiveAccess(entry['link_source']);
  const local = authority.session;
  const hash = await verifyProtectedCopy({ runtime, senderKey, copy });
  await verifyLinkedGrant({
    runtime,
    local,
    events: authority.events,
    seed,
    grant,
    source,
    id: copy.manifest.scope.id,
    hash,
    statement: linkHistoryStatement(grant.body),
  });
  const text = await openArchiveForDevice({
    reader: runtime,
    device: local,
    seed,
    envelope: base64(grant.envelope, 2048),
    record: decodePilotArchive(copy.manifest.scope, copy.archive),
  });
  return { text, hash };
}
