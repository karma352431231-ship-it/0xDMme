import { base64, encode, object, uuid } from '../../shared/account/index.ts';
import { canonical, digest, fingerprint } from '../../shared/devices/index.ts';
import type { DirectoryEvent } from '../../shared/devices/index.ts';
import {
  archiveAccess,
  pilotArchiveKeyBytes,
} from '../../shared/openmls-pilot/archive-access.ts';
import type { ArchiveDevice } from '../../shared/openmls-pilot/archive-access.ts';
import {
  groupArchiveGrant,
  groupArchiveGrantContext,
  groupArchiveProof,
  groupArchiveStatement,
} from '../../shared/openmls-pilot/group-archive.ts';
import type {
  GroupArchiveProof,
  GroupArchiveScope,
} from '../../shared/openmls-pilot/group-archive.ts';
import {
  groupLinkGrant,
  groupLinkStatement,
} from '../../shared/openmls-pilot/group-link-history.ts';
import type { GroupLinkGrant } from '../../shared/openmls-pilot/group-link-history.ts';
import { pilotSignatureBytes } from '../../shared/openmls-pilot/index.ts';
import type { Bytes, OpenMlsBindings } from './bindings.ts';
import type { SourceTurn, Destination } from './link-history-types.ts';
import { importArchiveKey } from './group-archive-epoch.ts';
import type { GroupArchiveEpoch } from './group-archive-epoch.ts';
import { verifyLinkedGrant } from './link-grant-verification.ts';

function openLinkedSource(
  turn: SourceTurn,
  scope: GroupArchiveScope,
  input: unknown,
): Bytes {
  const local = turn.authority.session,
    linked = groupLinkGrant(input);
  if (
    linked.groupId !== scope.groupId ||
    linked.body.message !== scope.id ||
    linked.body.accountId !== local.accountId ||
    linked.body.targetDevice !== local.deviceId
  )
    throw new Error('Linked group source scope differs.');
  return turn.runtime.open_archive_key(
    turn.seed,
    groupArchiveGrantContext(scope, local),
    base64(linked.envelope, 2048),
  );
}
async function openSource(
  turn: SourceTurn,
  scope: GroupArchiveScope,
  input: unknown,
): Promise<Bytes | undefined> {
  const data = object(input),
    local = turn.authority.session;
  if (data['linked']) return openLinkedSource(turn, scope, data['linked']);
  const grant = groupArchiveGrant(data['original']);
  if (
    grant.accountId !== local.accountId ||
    (grant.deviceId !== null && grant.deviceId !== local.deviceId)
  )
    throw new Error('Group source recipient differs.');
  const seed = grant.deviceId === null ? turn.root : turn.seed;
  if (!seed) return;
  if (
    grant.keyHash !==
    (await digest(encode(turn.runtime.archive_public_key(seed))))
  )
    throw new Error('Group source key differs.');
  return turn.runtime.open_archive_key(
    seed,
    groupArchiveGrantContext(scope, grant),
    base64(grant.envelope, 2048),
  );
}
async function prepare(
  turn: SourceTurn,
  destination: Destination,
  value: unknown,
): Promise<{ head: string; grant: GroupLinkGrant } | undefined> {
  const raw = object(value),
    proof = groupArchiveProof(raw['proof']);
  const scope = proof.manifest.scope,
    local = turn.authority.session,
    target = destination.access.body;
  if (scope.id !== raw['id'] || scope.groupId !== raw['groupId'])
    throw new Error('Linked group archive differs.');
  const key = await openSource(turn, scope, raw['grant']);
  if (!key) return;
  try {
    const envelope = encode(
      turn.runtime.seal_archive_key(
        base64(target.archiveKey, pilotArchiveKeyBytes),
        groupArchiveGrantContext(scope, target),
        key,
      ),
    );
    const body = {
      accountId: local.accountId,
      sourceDevice: local.deviceId,
      targetDevice: target.deviceId,
      linkDirectory: destination.linkDirectory,
      message: scope.id,
      messageHash: await digest(canonical(proof)),
      keyHash: await digest(target.archiveKey),
      envelopeHash: await digest(envelope),
    };
    const grant = groupLinkGrant({
      groupId: scope.groupId,
      body,
      envelope,
      signature: encode(
        turn.device.sign_statement(groupLinkStatement(scope.groupId, body)),
      ),
    });
    return { head: fingerprint(raw['head']), grant };
  } finally {
    key.fill(0);
  }
}
export async function transferLinkedGroupPage(
  turn: SourceTurn,
  destination: Destination,
  input: {
    after: string | null;
    request: (fields: Record<string, unknown>) => Promise<unknown>;
  },
): Promise<string | null> {
  const page = object(
    await input.request({
      operation: 'protected-link-group-page',
      device: destination.access.body.deviceId,
      after: input.after,
    }),
  );
  if (!Array.isArray(page['items']) || page['items'].length > 4)
    throw new Error('Invalid linked group history page.');
  for (const row of page['items']) {
    turn.signal.throwIfAborted();
    const prepared = await prepare(turn, destination, row);
    if (prepared) {
      const receipt = object(
        await input.request({
          operation: 'protected-link-group-publish',
          ...prepared,
        }),
      );
      if (receipt['status'] !== 'saved')
        throw new Error('Linked group grant was not accepted.');
    }
  }
  return page['next'] === null ? null : uuid(page['next']);
}
export async function openLinkedGroupArchive(input: {
  runtime: OpenMlsBindings;
  local: ArchiveDevice;
  events: readonly DirectoryEvent[];
  seed: Bytes;
  scope: GroupArchiveScope;
  proof: GroupArchiveProof;
  publisherKey: Bytes;
  raw: Record<string, unknown>;
}): Promise<GroupArchiveEpoch> {
  const { runtime, local, events, seed, scope, proof, publisherKey, raw } =
    input;
  const grant = groupLinkGrant(raw['linkedGrant']),
    source = archiveAccess(raw['linkSource']);
  if (
    grant.groupId !== scope.groupId ||
    !runtime.verify_identity_signature(
      publisherKey,
      groupArchiveStatement(proof.manifest),
      base64(proof.signature, pilotSignatureBytes),
    )
  )
    throw new Error('Linked group archive publisher differs.');
  await verifyLinkedGrant({
    runtime,
    local,
    events,
    seed,
    grant,
    source,
    id: scope.id,
    hash: await digest(canonical(proof)),
    statement: groupLinkStatement(scope.groupId, grant.body),
  });
  const key = runtime.open_archive_key(
    seed,
    groupArchiveGrantContext(scope, local),
    base64(grant.envelope, 2048),
  );
  return { scope, key: await importArchiveKey(key) };
}
