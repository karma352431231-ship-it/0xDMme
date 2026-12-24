import { verifiedOnceLink } from './ephemeral-link-history.ts';
import type { VaultAuthority } from '../vault-authority/index.ts';
import { verifiedReadyAccesses } from './archive-authority.ts';
import { wrapRecipientGrants, withOnceGrant } from './recipient-grants.ts';
import { recipientGrantBundle } from '../../shared/openmls-pilot/recipient-grants.ts';
import type { RecipientGrantBundle } from '../../shared/openmls-pilot/recipient-grants.ts';
import {
  AccountError,
  base64,
  encode,
  object,
} from '../../shared/account/index.ts';
import { canonical, digest } from '../../shared/devices/index.ts';
import {
  groupOnceBundleBytes,
  groupOnceGrantContext,
  protectedGroupOnceHash,
  protectedGroupOnceManifest,
  verifyGroupOnceBundle,
} from '../../shared/openmls-pilot/group-view-once.ts';
import type { ProtectedGroupOnceManifest } from '../../shared/openmls-pilot/group-view-once.ts';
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
import type { ArchiveDevice } from '../../shared/openmls-pilot/archive-access.ts';
import type { Bytes, OpenMlsBindings } from './bindings.ts';
import type { GroupSessionSyncInput } from './group-session-sync.ts';
import type { GroupArchiveScope } from '../../shared/openmls-pilot/group-archive.ts';
import { readGroupArchiveParticipants } from './group-archive-transport.ts';

export interface ProtectedGroupOncePayload {
  manifest: ProtectedGroupOnceManifest;
  bundles: RecipientGrantBundle[];
  bytes: string;
  text: string;
}

async function prepareOnce(
  input: GroupSessionSyncInput,
  draft: { id: string; content: ViewOnceContent; epoch: GroupArchiveScope },
): Promise<ProtectedGroupOncePayload> {
  const material = await readGroupArchiveParticipants(input);
  const { epoch, id, content } = draft;
  if (material.cut !== epoch.cut)
    throw new AccountError(
      409,
      'Protected group view-once audience changed.',
      'stale-send-material',
    );
  const scope = {
    id,
    recipient: epoch.groupId,
    sender: input.local.accountId,
    senderDevice: input.local.deviceId,
    epoch: epoch.epoch,
    head: epoch.head,
    cut: epoch.cut,
  };
  const participants = material.participants.filter(
    ({ directory }) => directory.accountId !== scope.sender,
  );
  const prepared = await prepareViewOnceWithKey(
    { ...scope, scope: 'group', content },
    async (raw) => {
      const bundles = [];
      for (const participant of participants)
        bundles.push(
          await wrapRecipientGrants({
            runtime: input.runtime,
            context: (recipient) => groupOnceGrantContext(scope, recipient),
            participant,
            raw,
            accesses: verifiedReadyAccesses,
          }),
        );
      return bundles;
    },
  );
  try {
    const bundles = prepared.keys;
    bundles.sort((a, b) => (a.accountId < b.accountId ? -1 : 1));
    const recipients = await Promise.all(
      bundles.map(async (bundle) => ({
        accountId: bundle.accountId,
        bytes: groupOnceBundleBytes(bundle),
        hash: await digest(canonical(bundle)),
      })),
    );
    const manifest = protectedGroupOnceManifest({
      version: 2,
      ...prepared.identity,
      ...scope,
      media: !!content.file,
      bytes: prepared.bytes.length,
      hash: prepared.hash,
      iv: prepared.iv,
      recipients,
    });
    const { text } = await describeViewOnce(
      {
        id,
        policy: manifest.policy,
        hash: await protectedGroupOnceHash(manifest),
      },
      content,
    );
    return { manifest, bundles, text, bytes: encode(prepared.bytes) };
  } finally {
    prepared.bytes.fill(0);
  }
}

export function protectedGroupOncePayload(
  value: unknown,
): ProtectedGroupOncePayload {
  const raw = object(value);
  if (
    typeof raw['bytes'] !== 'string' ||
    typeof raw['text'] !== 'string' ||
    !Array.isArray(raw['bundles'])
  )
    throw new Error('Invalid protected group view-once draft.');
  const manifest = protectedGroupOnceManifest(raw['manifest']);
  if (raw['bundles'].length !== manifest.recipients.length)
    throw new Error('Invalid protected group view-once draft.');
  return {
    manifest,
    bundles: raw['bundles'].map(recipientGrantBundle),
    bytes: raw['bytes'],
    text: raw['text'],
  };
}

async function uploadOnce(
  payload: ProtectedGroupOncePayload,
  api: ViewOnceApi,
) {
  const { manifest } = payload;
  const common = { scope: 'group', peer: manifest.recipient };
  const hash = await protectedGroupOnceHash(manifest);
  const bytes = base64(payload.bytes, viewOnceCipherBytes);
  try {
    const state = object(
      await api('view-once-group-reserve', { ...common, manifest }),
    );
    for (const bundle of payload.bundles) {
      await verifyGroupOnceBundle(manifest, bundle);
      const response = object(
        await api('view-once-group-grant', {
          ...common,
          id: manifest.id,
          hash,
          bundle,
        }),
      );
      if (response['accountId'] !== bundle.accountId)
        throw new Error('View-once grant upload differs.');
    }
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

export interface GroupOnceDraft {
  id: string;
  content: ViewOnceContent;
  previous?: ProtectedGroupOncePayload;
  api: ViewOnceApi;
  save(payload: ProtectedGroupOncePayload): Promise<void>;
}

export async function prepareProtectedGroupOnce(
  input: GroupSessionSyncInput,
  epoch: GroupArchiveScope,
  draft: GroupOnceDraft,
) {
  let payload = draft.previous;
  if (
    payload &&
    (payload.manifest.cut !== epoch.cut || payload.manifest.head !== epoch.head)
  ) {
    try {
      await draft.api('view-once-cancel', {
        scope: 'group',
        peer: epoch.groupId,
        id: draft.id,
        hash: await protectedGroupOnceHash(payload.manifest),
      });
    } catch (error) {
      if (!(error instanceof AccountError) || error.status !== 410) throw error;
    }
    payload = undefined;
  }
  if (!payload) {
    payload = await prepareOnce(input, {
      id: draft.id,
      content: draft.content,
      epoch,
    });
    await draft.save(payload);
    draft.previous = payload;
  }
  await uploadOnce(payload, draft.api);
  return {
    text: payload.text,
    hash: await protectedGroupOnceHash(payload.manifest),
  };
}

interface GroupOnceOpen {
  authority?: VaultAuthority;
  local: ArchiveDevice;
  runtime: OpenMlsBindings;
  id: string;
  group: string;
  sender: string;
  metadata: ViewOnceMetadata;
  status: Record<string, unknown>;
  open(): Promise<unknown>;
  diagnostic?: LoadTrace | undefined;
  media?: ViewOnceMediaBuffer | undefined;
}

async function openWithSeed(
  input: GroupOnceOpen,
  deviceId: string | null,
  seed: Bytes,
  keyHash: string,
) {
  const linked = await verifiedOnceLink(
    { ...input, kind: 'group-once' },
    { deviceId, seed, keyHash },
  );
  const response = object(await input.open());
  const manifest = protectedGroupOnceManifest(response['manifest']);
  if (
    manifest.id !== input.id ||
    manifest.recipient !== input.group ||
    manifest.sender !== input.sender ||
    manifest.policy !== input.metadata.policy ||
    (await protectedGroupOnceHash(manifest)) !== input.metadata.hash
  )
    throw new Error(
      'View-once delivery differs from its authenticated message.',
    );
  const bundle = await verifyGroupOnceBundle(manifest, response['bundle']);
  const grant = bundle.grants.find(
    (g) => g.deviceId === deviceId && g.keyHash === keyHash,
  );
  const envelope = grant?.envelope ?? linked;
  if (bundle.accountId !== input.local.accountId || !envelope)
    throw new Error('View-once recipient grant differs.');
  return decryptViewOnceWithKey({
    ...input,
    header: manifest,
    ciphertext: response['bytes'],
    unwrap: () =>
      Promise.resolve(
        input.runtime.open_archive_key(
          seed,
          groupOnceGrantContext(manifest, {
            accountId: input.local.accountId,
            deviceId,
          }),
          base64(envelope, 2048),
        ),
      ),
  });
}

/** Verify that a local recipient key exists before the one-time server grant. */
export function openProtectedGroupOnce(
  input: GroupOnceOpen,
): Promise<ViewOnceContent> {
  return withOnceGrant(input, (device, seed, hash) =>
    openWithSeed(input, device, seed, hash),
  );
}
