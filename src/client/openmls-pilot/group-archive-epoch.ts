import { base64, encode } from '../../shared/account/index.ts';
import { canonical, digest, eventHash } from '../../shared/devices/index.ts';
import { groupEventHash } from '../../shared/groups/index.ts';
import type { GroupEvent } from '../../shared/groups/index.ts';
import { pilotArchiveKeyBytes } from '../../shared/openmls-pilot/archive-access.ts';
import { pilotSignatureBytes } from '../../shared/openmls-pilot/index.ts';
import {
  groupArchiveGrantContext,
  groupArchiveManifest,
  groupArchivePage,
  groupArchivePageBytes,
  groupArchivePageHash,
  groupArchivePageSize,
  groupArchiveProof,
  groupArchiveRecipientId,
  groupArchiveScope,
  groupArchiveStatement,
} from '../../shared/openmls-pilot/group-archive.ts';
import type {
  GroupArchiveGrant,
  GroupArchivePage,
  GroupArchiveProof,
  GroupArchiveRecipient,
  GroupArchiveScope,
} from '../../shared/openmls-pilot/group-archive.ts';
import { groupAudienceCut } from '../../shared/openmls-pilot/group-material.ts';
import { verifiedArchiveAccesses } from './archive-authority.ts';
import type { ArchiveParticipant } from './archive-authority.ts';
import type { Bytes, OpenMlsBindings, OpenMlsDevice } from './bindings.ts';

interface GrantMaterial {
  recipient: GroupArchiveRecipient;
  keyHash: string;
  key: Bytes;
}

export interface GroupArchiveEpoch {
  scope: GroupArchiveScope;
  key: CryptoKey;
}

function invalidArchive() {
  return new Error('Protected group archive authority differs.');
}

export async function importArchiveKey(raw: Bytes): Promise<CryptoKey> {
  try {
    if (raw.length !== 32) throw invalidArchive();
    return await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, [
      'encrypt',
      'decrypt',
    ]);
  } finally {
    raw.fill(0);
  }
}

interface GroupArchiveInput {
  runtime: OpenMlsBindings;
  scope: GroupArchiveScope;
  group: GroupEvent;
  participants: readonly ArchiveParticipant[];
  publisher: Pick<OpenMlsDevice, 'sign_statement' | 'signing_key'>;
}

async function verifyAudience(input: GroupArchiveInput) {
  const { scope, group, participants } = input;
  if (
    scope.groupId !== group.groupId ||
    scope.epoch !== group.epoch ||
    scope.head !== (await groupEventHash(group))
  )
    throw invalidArchive();
  const ordered = [...participants].sort((first, second) =>
    first.directory.accountId < second.directory.accountId ? -1 : 1,
  );
  const directories = await Promise.all(
    ordered.map(async ({ directory }) => ({
      accountId: directory.accountId,
      head: await eventHash(directory),
    })),
  );
  const cut = await groupAudienceCut(scope, group, directories);
  if (cut !== scope.cut) throw invalidArchive();
  return ordered;
}

async function grantMaterials(
  input: GroupArchiveInput,
): Promise<GrantMaterial[]> {
  const { runtime, scope, publisher } = input;
  const participants = await verifyAudience(input);
  const materials: GrantMaterial[] = [];
  let authorizedPublisher = false;
  for (const participant of participants) {
    const accountId = participant.directory.accountId;
    if (participant.archiveKey.length !== pilotArchiveKeyBytes)
      throw invalidArchive();
    materials.push({
      recipient: { accountId, deviceId: null },
      key: participant.archiveKey,
      keyHash: await digest(encode(participant.archiveKey)),
    });
    for (const access of await verifiedArchiveAccesses(runtime, participant)) {
      if (
        access.device.accountId === scope.publisher &&
        access.device.deviceId === scope.device &&
        access.signingKey === encode(publisher.signing_key())
      )
        authorizedPublisher = true;
      materials.push({
        recipient: access.device,
        keyHash: access.keyHash,
        key: access.key,
      });
    }
  }
  if (!authorizedPublisher) throw invalidArchive();
  return materials.sort((first, second) =>
    groupArchiveRecipientId(first.recipient) <
    groupArchiveRecipientId(second.recipient)
      ? -1
      : 1,
  );
}

function sealGrants(input: {
  runtime: OpenMlsBindings;
  scope: GroupArchiveScope;
  raw: Bytes;
  materials: GrantMaterial[];
}): GroupArchivePage[] {
  const { runtime, scope, raw, materials } = input;
  const pages: GroupArchivePage[] = [];
  for (
    let offset = 0;
    offset < materials.length;
    offset += groupArchivePageSize
  ) {
    const grants = materials
      .slice(offset, offset + groupArchivePageSize)
      .map(({ recipient, keyHash, key }): GroupArchiveGrant => ({
        ...recipient,
        keyHash,
        envelope: encode(
          runtime.seal_archive_key(
            key,
            groupArchiveGrantContext(scope, recipient),
            raw,
          ),
        ),
      }));
    pages.push(groupArchivePage({ position: pages.length, grants }));
  }
  return pages;
}

/** One recoverable key for the signed group membership and device-directory cut. */
export async function prepareGroupArchiveEpoch(
  input: GroupArchiveInput,
): Promise<{
  epoch: GroupArchiveEpoch;
  proof: GroupArchiveProof;
  pages: GroupArchivePage[];
}> {
  const scope = groupArchiveScope(input.scope);
  const materials = await grantMaterials({ ...input, scope });
  const raw = crypto.getRandomValues(new Uint8Array(32));
  try {
    const pages = sealGrants({ runtime: input.runtime, scope, raw, materials });
    const refs = await Promise.all(
      pages.map(async (page) => ({
        count: page.grants.length,
        bytes: groupArchivePageBytes(page),
        hash: await groupArchivePageHash(scope, page),
      })),
    );
    const manifest = groupArchiveManifest({ version: 1, scope, pages: refs });
    const proof = {
      manifest,
      signature: encode(
        input.publisher.sign_statement(groupArchiveStatement(manifest)),
      ),
    };
    return { epoch: { scope, key: await importArchiveKey(raw) }, proof, pages };
  } finally {
    raw.fill(0);
  }
}

async function verifiedGrant(input: {
  runtime: OpenMlsBindings;
  scope: GroupArchiveScope;
  proof: unknown;
  page: unknown;
  recipient: GroupArchiveRecipient;
  publisherKey: Bytes;
}) {
  const proof = groupArchiveProof(input.proof);
  const manifest = proof.manifest;
  if (canonical(manifest.scope) !== canonical(groupArchiveScope(input.scope)))
    throw invalidArchive();
  if (
    !input.runtime.verify_identity_signature(
      input.publisherKey,
      groupArchiveStatement(manifest),
      base64(proof.signature, pilotSignatureBytes),
    )
  )
    throw invalidArchive();
  const page = groupArchivePage(input.page);
  const ref = manifest.pages[page.position];
  if (
    !ref ||
    ref.count !== page.grants.length ||
    ref.bytes !== groupArchivePageBytes(page) ||
    ref.hash !== (await groupArchivePageHash(manifest.scope, page))
  )
    throw invalidArchive();
  const grant = page.grants.find(
    (value) =>
      groupArchiveRecipientId(value) ===
      groupArchiveRecipientId(input.recipient),
  );
  if (!grant) throw invalidArchive();
  return { scope: manifest.scope, grant };
}

export async function openGroupArchiveEpoch(input: {
  runtime: OpenMlsBindings;
  scope: GroupArchiveScope;
  proof: unknown;
  page: unknown;
  recipient: GroupArchiveRecipient;
  publisherKey: Bytes;
  seed: Bytes;
}): Promise<GroupArchiveEpoch> {
  const { runtime, recipient, seed } = input;
  const { scope, grant } = await verifiedGrant(input);
  if (
    (await digest(encode(runtime.archive_public_key(seed)))) !== grant.keyHash
  )
    throw invalidArchive();
  const raw = runtime.open_archive_key(
    seed,
    groupArchiveGrantContext(scope, recipient),
    base64(grant.envelope, 2048),
  );
  return { scope, key: await importArchiveKey(raw) };
}
