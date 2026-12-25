import { verifiedOnceLink } from './ephemeral-link-history.ts';
import type { VaultAuthority } from '../vault-authority/index.ts';
import {
  AccountError,
  base64,
  encode,
  object,
} from '../../shared/account/index.ts';
import { digest, eventHash } from '../../shared/devices/index.ts';
import {
  directOnceGrantContext,
  protectedDirectOnceHash,
  protectedDirectOnceManifest,
} from '../../shared/openmls-pilot/direct-view-once.ts';
import type { ProtectedDirectOnceManifest } from '../../shared/openmls-pilot/direct-view-once.ts';
import type { ArchiveDevice } from '../../shared/openmls-pilot/archive-access.ts';
import {
  viewOnceChunkBytes,
  viewOnceCipherBytes,
} from '../../shared/view-once/index.ts';
import type { ViewOnceContent } from '../../shared/view-once/index.ts';
import {
  decryptViewOnceWithKey,
  describeViewOnce,
  prepareViewOnceWithKey,
} from '../view-once/index.ts';
import type { ViewOnceApi, ViewOnceMetadata } from '../view-once/index.ts';
import type { ViewOnceMediaBuffer } from '../view-once-media-buffer/index.ts';
import type { LoadTrace } from '../chat-sync-diagnostics/index.ts';
import type { Bytes, OpenMlsBindings } from './bindings.ts';
import type { ArchiveParticipant } from './archive-authority.ts';
import { verifiedReadyAccesses } from './archive-authority.ts';
import { wrapRecipientGrants, withOnceGrant } from './recipient-grants.ts';

export interface ProtectedDirectOncePayload {
  manifest: ProtectedDirectOnceManifest;
  bytes: string;
  text: string;
}

export interface DirectOnceDraft {
  scope?: 'private' | 'public';
  content(): Promise<ViewOnceContent>;
  previous?: ProtectedDirectOncePayload;
  api: ViewOnceApi;
  save(payload: ProtectedDirectOncePayload): Promise<void>;
}
interface PrepareDirectOnce {
  runtime: OpenMlsBindings;
  local: ArchiveDevice;
  id: string;
  senderDirectory: string;
  recipient: ArchiveParticipant;
}

async function prepareOnce(
  input: PrepareDirectOnce,
  content: ViewOnceContent,
  kind: 'private' | 'public',
): Promise<ProtectedDirectOncePayload> {
  const scope = {
    scope: kind,
    id: input.id,
    sender: input.local.accountId,
    senderDevice: input.local.deviceId,
    recipient: input.recipient.directory.accountId,
    senderDirectory: input.senderDirectory,
    recipientDirectory: await eventHash(input.recipient.directory),
  };
  const prepared = await prepareViewOnceWithKey({ ...scope, content }, (raw) =>
    wrapRecipientGrants({
      runtime: input.runtime,
      participant: input.recipient,
      raw,
      context: (recipient) => directOnceGrantContext(scope, recipient),
    }),
  );
  try {
    const manifest = protectedDirectOnceManifest({
      ...prepared.identity,
      ...scope,
      version: 2,
      bytes: prepared.bytes.length,
      hash: prepared.hash,
      iv: prepared.iv,
      bundle: prepared.keys,
    });
    const { text } = await describeViewOnce(
      {
        id: input.id,
        policy: manifest.policy,
        hash: await protectedDirectOnceHash(manifest),
      },
      content,
    );
    return { manifest, text, bytes: encode(prepared.bytes) };
  } finally {
    prepared.bytes.fill(0);
  }
}

export async function cancelProtectedDirectOnce(
  payload: ProtectedDirectOncePayload,
  api: ViewOnceApi,
) {
  const { manifest } = payload;
  try {
    await api('view-once-cancel', {
      scope: manifest.scope,
      peer: manifest.recipient,
      id: manifest.id,
      hash: await protectedDirectOnceHash(manifest),
    });
  } catch (error) {
    if (!(error instanceof AccountError) || error.status !== 410) throw error;
  }
}

async function uploadOnce(
  payload: ProtectedDirectOncePayload,
  api: ViewOnceApi,
) {
  const manifest = protectedDirectOnceManifest(payload.manifest);
  const hash = await protectedDirectOnceHash(manifest);
  const common = { scope: manifest.scope, peer: manifest.recipient };
  const bytes = base64(payload.bytes, viewOnceCipherBytes);
  try {
    const state = object(
      await api('view-once-protected-create', { ...common, manifest }),
    );
    let offset = state['offset'];
    if (
      typeof offset !== 'number' ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset > bytes.length ||
      bytes.length !== manifest.bytes
    )
      throw new Error('Invalid view-once upload offset.');
    while (offset < bytes.length) {
      const chunk = bytes.subarray(offset, offset + viewOnceChunkBytes);
      const response = object(
        await api('view-once-part', {
          ...common,
          id: manifest.id,
          hash,
          offset,
          bytes: encode(chunk),
        }),
      );
      if (response['offset'] !== offset + chunk.length)
        throw new Error('View-once upload offset differs.');
      offset += chunk.length;
    }
  } finally {
    bytes.fill(0);
  }
}

/** A stored upload is reused only while it reaches exactly the keys the
 * recipient has now: a device that became ready needs its own envelope. */
async function reachesRecipient(
  input: PrepareDirectOnce,
  { manifest }: ProtectedDirectOncePayload,
): Promise<boolean> {
  const { runtime, recipient, senderDirectory } = input;
  if (
    manifest.senderDirectory !== senderDirectory ||
    manifest.recipientDirectory !== (await eventHash(recipient.directory))
  )
    return false;
  const expected = new Map<string | null, string>([
    [null, await digest(encode(recipient.archiveKey))],
  ]);
  for (const { device, keyHash } of await verifiedReadyAccesses(
    runtime,
    recipient,
  ))
    expected.set(device.deviceId, keyHash);
  const { grants } = manifest.bundle;
  return (
    grants.length === expected.size &&
    grants.every(({ deviceId, keyHash }) => expected.get(deviceId) === keyHash)
  );
}

export async function prepareProtectedDirectOnce(
  input: PrepareDirectOnce,
  draft: DirectOnceDraft,
) {
  let payload = draft.previous;
  if (
    payload &&
    (payload.manifest.scope !== (draft.scope ?? 'private') ||
      !(await reachesRecipient(input, payload)))
  ) {
    await cancelProtectedDirectOnce(payload, draft.api);
    payload = undefined;
  }
  if (!payload) {
    payload = await prepareOnce(
      input,
      await draft.content(),
      draft.scope ?? 'private',
    );
    await draft.save(payload);
  }
  await uploadOnce(payload, draft.api);
  return {
    text: payload.text,
    viewOnceHash: await protectedDirectOnceHash(payload.manifest),
  };
}

export interface DirectOnceOpen {
  scope?: 'private' | 'public';
  authority?: VaultAuthority;
  privateAuthority?: VaultAuthority;
  runtime: OpenMlsBindings;
  local: ArchiveDevice;
  id: string;
  sender: string;
  metadata: ViewOnceMetadata;
  status: Record<string, unknown>;
  open(): Promise<unknown>;
  diagnostic?: LoadTrace | undefined;
  media?: ViewOnceMediaBuffer | undefined;
}

async function readVerifiedHeader(input: DirectOnceOpen) {
  const response = object(await input.open());
  const header = protectedDirectOnceManifest(response['header']);
  if (
    header.scope !== (input.scope ?? 'private') ||
    header.id !== input.id ||
    header.sender !== input.sender ||
    header.recipient !== input.local.accountId ||
    header.policy !== input.metadata.policy ||
    (await protectedDirectOnceHash(header)) !== input.metadata.hash
  )
    throw new Error(
      'View-once delivery differs from its authenticated message.',
    );
  return { header, ciphertext: response['bytes'] };
}

async function openWithSeed(
  input: DirectOnceOpen,
  deviceId: string | null,
  seed: Bytes,
  keyHash: string,
) {
  const linked = await verifiedOnceLink(
    {
      ...input,
      kind: input.scope === 'public' ? 'public-once' : 'private-once',
    },
    { deviceId, seed, keyHash },
  );
  const { header, ciphertext } = await readVerifiedHeader(input);
  const grant = header.bundle.grants.find(
    (value) => value.deviceId === deviceId && value.keyHash === keyHash,
  );
  const envelope = grant?.envelope ?? linked;
  if (!envelope) throw new Error('View-once recipient grant differs.');
  return decryptViewOnceWithKey({
    ...input,
    header,
    ciphertext,
    unwrap: () =>
      Promise.resolve(
        input.runtime.open_archive_key(
          seed,
          directOnceGrantContext(header, {
            accountId: input.local.accountId,
            deviceId,
          }),
          base64(envelope, 2048),
        ),
      ),
  });
}

export function openProtectedDirectOnce(input: DirectOnceOpen) {
  return withOnceGrant(input, (device, seed, hash) =>
    openWithSeed(input, device, seed, hash),
  );
}
