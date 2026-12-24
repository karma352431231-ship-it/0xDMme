import { base64, encode, object, uuid } from '../../shared/account/index.ts';
import { canonical, digest } from '../../shared/devices/index.ts';
import {
  archiveAccess,
  pilotArchiveKeyBytes,
} from '../../shared/openmls-pilot/archive-access.ts';
import type {
  ArchiveAccess,
  ArchiveDevice,
} from '../../shared/openmls-pilot/archive-access.ts';
import {
  ephemeralGrant,
  ephemeralLinkStatement,
} from '../../shared/openmls-pilot/ephemeral-link.ts';
import type {
  LinkedEphemeralGrant,
  LinkedEphemeralKind,
} from '../../shared/openmls-pilot/ephemeral-link.ts';
import {
  directOnceGrantContext,
  protectedDirectOnceHash,
  protectedDirectOnceManifest,
} from '../../shared/openmls-pilot/direct-view-once.ts';
import {
  groupOnceGrantContext,
  protectedGroupOnceHash,
  protectedGroupOnceManifest,
  verifyGroupOnceBundle,
} from '../../shared/openmls-pilot/group-view-once.ts';
import type { GroupArchiveRecipient } from '../../shared/openmls-pilot/group-archive.ts';
import type { RecipientGrantBundle } from '../../shared/openmls-pilot/recipient-grants.ts';
import {
  protectedStatusGrantContext,
  statusEnvelope,
} from '../../shared/status/index.ts';
import { readCheckpoint } from '../device-storage/index.ts';
import type { VaultAuthority } from '../vault-authority/index.ts';
import { withArchiveSeed } from './archive-key-store.ts';
import type { Bytes, OpenMlsBindings, OpenMlsDevice } from './bindings.ts';
import { openPilotDevice } from './device-custody.ts';
import {
  verifyHandleLinkDestination,
  verifyHandleLinkProof,
} from './handle-link-history.ts';
import type { SourceTurn, Destination } from './link-history-types.ts';
import { verifyLinkedGrant } from './link-grant-verification.ts';
import { storedRecoveryMaterial } from './recovery-material-store.ts';
import { eraseRecoveryMaterial } from './recovery.ts';

interface Subject {
  id: string;
  hash: string;
  bundle: RecipientGrantBundle;
  context(recipient: GroupArchiveRecipient): Bytes;
}
async function subject(
  kind: LinkedEphemeralKind,
  input: Record<string, unknown>,
): Promise<Subject> {
  if (kind === 'status') {
    const envelope = statusEnvelope(input['subject']);
    if (envelope.version !== 2)
      throw new Error('Protected status grant unavailable.');
    return {
      id: envelope.id,
      hash: await digest(canonical(envelope)),
      bundle: envelope.recipient.grants,
      context: (recipient) =>
        protectedStatusGrantContext(envelope, envelope.recipient, recipient),
    };
  }
  if (kind === 'group-once') {
    const manifest = protectedGroupOnceManifest(input['subject']),
      bundle = await verifyGroupOnceBundle(manifest, input['bundle']);
    return {
      id: manifest.id,
      hash: await protectedGroupOnceHash(manifest),
      bundle,
      context: (recipient) => groupOnceGrantContext(manifest, recipient),
    };
  }
  const manifest = protectedDirectOnceManifest(input['subject']);
  if (manifest.scope !== (kind === 'private-once' ? 'private' : 'public'))
    throw new Error('Protected one-time scope differs.');
  return {
    id: manifest.id,
    hash: await protectedDirectOnceHash(manifest),
    bundle: manifest.bundle,
    context: (recipient) => directOnceGrantContext(manifest, recipient),
  };
}
interface Source {
  runtime: OpenMlsBindings;
  device: OpenMlsDevice;
  seed: Bytes;
  root: Bytes | null;
  local: ArchiveDevice;
  target: ArchiveAccess;
  linkDirectory: string;
  route?: LinkedEphemeralGrant['route'];
}
function openLinkedSource(
  source: Source,
  subject: Subject,
  linked: unknown,
): Bytes {
  const { runtime, local, seed } = source;
  const grant = ephemeralGrant(linked);
  if (
    grant.body.message !== subject.id ||
    grant.body.messageHash !== subject.hash ||
    grant.body.targetDevice !== local.deviceId ||
    grant.body.accountId !== local.accountId
  )
    throw new Error('Linked ephemeral source differs.');
  return runtime.open_archive_key(
    seed,
    subject.context(local),
    base64(grant.envelope, 2048),
  );
}
async function sourceKey(
  source: Source,
  subject: Subject,
  linked: unknown,
): Promise<Bytes | undefined> {
  const { runtime, local, seed, root } = source;
  if (linked) return openLinkedSource(source, subject, linked);
  const grant =
    subject.bundle.grants.find(({ deviceId }) => deviceId === local.deviceId) ??
    subject.bundle.grants.find(({ deviceId }) => deviceId === null);
  if (!grant) return;
  const selected = grant.deviceId === null ? root : seed;
  if (!selected) return;
  if (
    grant.keyHash !==
    (await digest(encode(runtime.archive_public_key(selected))))
  )
    throw new Error('Ephemeral source key differs.');
  return runtime.open_archive_key(
    selected,
    subject.context(grant),
    base64(grant.envelope, 2048),
  );
}
async function prepare(
  source: Source,
  kind: LinkedEphemeralKind,
  value: unknown,
): Promise<LinkedEphemeralGrant | undefined> {
  const row = object(value),
    material = await subject(kind, row),
    target = source.target.body,
    local = source.local;
  if (
    row['id'] !== material.id ||
    material.bundle.accountId !== local.accountId
  )
    throw new Error('Linked ephemeral scope differs.');
  if (
    material.bundle.grants.some(({ deviceId }) => deviceId === target.deviceId)
  )
    return;
  const key = await sourceKey(source, material, row['linked']);
  if (!key) return;
  try {
    const envelope = encode(
      source.runtime.seal_archive_key(
        base64(target.archiveKey, pilotArchiveKeyBytes),
        material.context(target),
        key,
      ),
    );
    const body = {
      accountId: local.accountId,
      sourceDevice: local.deviceId,
      targetDevice: target.deviceId,
      linkDirectory: source.linkDirectory,
      message: material.id,
      messageHash: material.hash,
      keyHash: await digest(target.archiveKey),
      envelopeHash: await digest(envelope),
    };
    const proof = {
      kind,
      body,
      ...(source.route ? { route: source.route } : {}),
    };
    return ephemeralGrant({
      ...proof,
      envelope,
      signature: encode(
        source.device.sign_statement(ephemeralLinkStatement(proof)),
      ),
    });
  } finally {
    key.fill(0);
  }
}
async function sendPage(
  source: Source,
  kind: LinkedEphemeralKind,
  input: {
    items: unknown[];
    request: (fields: Record<string, unknown>) => Promise<unknown>;
  },
) {
  for (const row of input.items) {
    const grant = await prepare(source, kind, row);
    if (grant) {
      const result = object(
        await input.request({
          operation: 'protected-link-ephemeral-publish',
          grant,
        }),
      );
      if (result['status'] !== 'saved')
        throw new Error('Linked ephemeral grant was not accepted.');
    }
  }
}
async function publicPage(
  turn: SourceTurn,
  destination: Destination,
  input: {
    material: unknown;
    items: unknown[];
    request: (fields: Record<string, unknown>) => Promise<unknown>;
  },
) {
  const dest = await verifyHandleLinkDestination(
    turn,
    destination,
    input.material,
    input.request,
  );
  if (!dest) return false;
  const local = dest.source.body,
    device = await openPilotDevice(turn.runtime, local),
    recovered = await storedRecoveryMaterial(local);
  try {
    if (encode(device.signing_key()) !== dest.source.body.signingKey)
      throw new Error('Handle source key differs.');
    await withArchiveSeed(local, (seed) =>
      sendPage(
        {
          runtime: turn.runtime,
          device,
          seed,
          root: recovered?.seed ?? null,
          local,
          target: dest.target,
          linkDirectory: dest.linkDirectory,
          route: dest.route,
        },
        'public-once',
        input,
      ),
    );
    return true;
  } finally {
    device.free();
    if (recovered) eraseRecoveryMaterial(recovered);
  }
}
export async function transferLinkedEphemeralPage(
  turn: SourceTurn,
  destination: Destination,
  input: {
    kind: LinkedEphemeralKind;
    after: string | null;
    request: (fields: Record<string, unknown>) => Promise<unknown>;
  },
): Promise<string | null | undefined> {
  const { kind, after, request } = input;
  const page = object(
    await request({
      operation: 'protected-link-ephemeral-page',
      kind,
      device: destination.access.body.deviceId,
      after,
    }),
  );
  if (!Array.isArray(page['items']) || page['items'].length > 8)
    throw new Error('Invalid linked ephemeral page.');
  const items = page['items'];
  if (kind === 'public-once') {
    if (
      !(await publicPage(turn, destination, {
        material: page['material'],
        items,
        request,
      }))
    )
      return undefined;
  } else
    await sendPage(
      {
        runtime: turn.runtime,
        device: turn.device,
        seed: turn.seed,
        root: turn.root,
        local: turn.authority.session,
        target: destination.access,
        linkDirectory: destination.linkDirectory,
      },
      kind,
      { items, request },
    );
  return page['next'] === null ? null : uuid(page['next']);
}
export function linkedEphemeralReference(
  raw: unknown,
): { deviceId: string; keyHash: string } | null {
  if (!raw) return null;
  const grant = ephemeralGrant(object(raw)['grant']);
  return { deviceId: grant.body.targetDevice, keyHash: grant.body.keyHash };
}
export async function verifyEphemeralCopy(input: {
  runtime: OpenMlsBindings;
  local: ArchiveDevice;
  seed: Bytes;
  keyHash: string;
  kind: LinkedEphemeralKind;
  id: string;
  hash: string;
  linked: unknown;
  authority?: VaultAuthority;
  privateAuthority?: VaultAuthority;
}): Promise<string> {
  const copy = object(input.linked),
    grant = ephemeralGrant(copy['grant']),
    source = archiveAccess(copy['source']);
  const { runtime, local, seed, id, hash, kind } = input;
  if (grant.kind !== kind || grant.body.keyHash !== input.keyHash)
    throw new Error('Linked ephemeral grant differs.');
  const statement = ephemeralLinkStatement(grant);
  if (kind === 'public-once') {
    if (!input.authority || !input.privateAuthority || !grant.route)
      throw new Error('Linked handle authority is missing.');
    await verifyHandleLinkProof({
      runtime,
      handle: input.authority,
      privateAuthority: input.privateAuthority,
      seed,
      grant: { ...grant, route: grant.route },
      source,
      id,
      hash,
      statement,
    });
  } else
    await verifyLinkedGrant({
      runtime,
      local,
      events:
        input.authority?.events ??
        (await readCheckpoint(local.accountId)).events,
      seed,
      grant,
      source,
      id,
      hash,
      statement,
    });
  return grant.envelope;
}

/** Confirm custody and the scoped QR envelope before consuming a single-use grant. */
export async function verifiedOnceLink(
  input: {
    runtime: OpenMlsBindings;
    local: ArchiveDevice;
    id: string;
    metadata: { hash: string };
    status: Record<string, unknown>;
    kind: LinkedEphemeralKind;
    authority?: VaultAuthority;
    privateAuthority?: VaultAuthority;
  },
  key: { deviceId: string | null; seed: Bytes; keyHash: string },
): Promise<string | null> {
  const { deviceId, seed, keyHash } = key;
  if (
    (await digest(encode(input.runtime.archive_public_key(seed)))) !== keyHash
  )
    throw new Error('View-once recipient key differs.');
  if (linkedEphemeralReference(input.status['linked'])?.deviceId !== deviceId)
    return null;
  return verifyEphemeralCopy({
    ...input,
    seed,
    keyHash,
    hash: input.metadata.hash,
    linked: input.status['linked'],
  });
}
