import { base64, encode, keys, object } from '../../shared/account/index.ts';
import { canonical, digest } from '../../shared/devices/index.ts';
import { groupTextBytes } from '../../shared/group-messages/index.ts';
import {
  groupArchiveMessageBytes,
  groupApplicationMessageBytes,
  groupHistoryHasLive,
  groupHistoryHeader,
  groupHistoryMessageHeader,
  groupHistoryCopyContext,
  groupHistoryCopyProof,
  groupHistoryCopyStatement,
  groupHistoryLiveStatement,
  groupHistoryKeyContext,
  groupHistoryMessageScope,
} from '../../shared/openmls-pilot/group-archive-message.ts';
import type {
  GroupHistoryCopyManifest,
  GroupHistoryHeader,
  GroupHistoryMessageScope,
} from '../../shared/openmls-pilot/group-archive-message.ts';
import { pilotSignatureBytes } from '../../shared/openmls-pilot/index.ts';
import { bytesHash } from '../../shared/vault/index.ts';
import {
  openAuthenticatedBytes,
  sealAuthenticatedBytes,
} from '../vault-crypto/index.ts';
import type { OpenMlsBindings, OpenMlsDevice, Bytes } from './bindings.ts';
import type { GroupArchiveEpoch } from './group-archive-epoch.ts';
import type { GroupArchiveScope } from '../../shared/openmls-pilot/group-archive.ts';
import { describeProtectedObject } from './object-reference.ts';
import { memberIdentity } from './member-identity.ts';

function assertScope(
  epoch: GroupArchiveScope,
  scope: GroupHistoryMessageScope,
) {
  if (scope.groupId !== epoch.groupId || scope.archiveId !== epoch.id)
    throw new Error('Protected group history epoch differs.');
}

function importMessageKey(raw: Bytes): Promise<CryptoKey> {
  if (raw.length !== 32)
    throw new Error('Invalid protected group message key.');
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, [
    'encrypt',
    'decrypt',
  ]);
}

async function sealLiveCopy(input: {
  epoch: GroupArchiveEpoch;
  scope: GroupHistoryMessageScope;
  plain: Bytes;
  sender: Pick<OpenMlsDevice, 'send' | 'session_id'>;
  live: { stage: string; mlsId: string };
  header?: GroupHistoryHeader;
}) {
  const { epoch, scope, plain, sender, live, header } = input;
  if (encode(sender.session_id()) !== live.mlsId)
    throw new Error('The protected group live session changed.');
  const raw = crypto.getRandomValues(new Uint8Array(32));
  try {
    const bytes = await sealAuthenticatedBytes(
      await importMessageKey(raw),
      plain,
      groupHistoryCopyContext(epoch.scope, scope),
    );
    const core = {
      scope,
      ciphertext: await describeProtectedObject(
        bytes,
        header ? groupApplicationMessageBytes : groupArchiveMessageBytes,
      ),
      ...(header ? { header } : {}),
    };
    const wrappedKey = encode(
      await sealAuthenticatedBytes(
        epoch.key,
        raw,
        groupHistoryKeyContext(epoch.scope, scope),
      ),
    );
    const packet = encode(
      sender.send(
        groupHistoryLiveStatement(
          core,
          encode(raw),
          header ? await digest(canonical(header)) : undefined,
        ),
      ),
    );
    const base = { ...core, wrappedKey, live: { ...live, packet } };
    const manifest: GroupHistoryCopyManifest = header
      ? { version: 4, ...base, header }
      : { version: 2, ...base };
    return { manifest, bytes };
  } finally {
    raw.fill(0);
  }
}

async function sealArchivedCopy(
  epoch: GroupArchiveEpoch,
  scope: GroupHistoryMessageScope,
  plain: Bytes,
  header?: GroupHistoryHeader,
) {
  const bytes = await sealAuthenticatedBytes(
    epoch.key,
    plain,
    groupHistoryCopyContext(epoch.scope, scope),
  );
  const ciphertext = await describeProtectedObject(
    bytes,
    header ? groupApplicationMessageBytes : groupArchiveMessageBytes,
  );
  const manifest: GroupHistoryCopyManifest = header
    ? { version: 3, scope, ciphertext, header }
    : { version: 1, scope, ciphertext };
  return { manifest, bytes };
}

/** A protected copy can keep the full existing group plaintext budget. */
export async function prepareGroupHistoryCopy(input: {
  epoch: GroupArchiveEpoch;
  scope: GroupHistoryMessageScope;
  sender: Pick<OpenMlsDevice, 'sign_statement' | 'send' | 'session_id'>;
  live?: { stage: string; mlsId: string };
  text: string;
  header?: GroupHistoryHeader;
}) {
  const { epoch, sender, text } = input;
  const header = input.header && groupHistoryMessageHeader(input.header);
  const scope = groupHistoryMessageScope(input.scope);
  assertScope(epoch.scope, scope);
  const plain = new TextEncoder().encode(text);
  try {
    if (!plain.length || plain.length > groupTextBytes + (header ? 256 : 0))
      throw new Error(
        'Protected group history content exceeds the group limit.',
      );
    const { manifest, bytes } = input.live
      ? await sealLiveCopy({
          epoch,
          scope,
          plain,
          sender,
          live: input.live,
          ...(header ? { header } : {}),
        })
      : await sealArchivedCopy(epoch, scope, plain, header);
    return {
      proof: {
        manifest,
        signature: encode(
          sender.sign_statement(groupHistoryCopyStatement(manifest)),
        ),
      },
      bytes,
    };
  } finally {
    plain.fill(0);
  }
}

interface CopyInput {
  runtime: OpenMlsBindings;
  proof: unknown;
  bytes: Bytes;
  senderKey: Bytes;
}

async function verifiedCopy(
  input: CopyInput,
  epoch: GroupArchiveScope,
): Promise<GroupHistoryCopyManifest> {
  const { runtime, bytes, senderKey } = input;
  const { manifest, signature } = groupHistoryCopyProof(input.proof);
  assertScope(epoch, manifest.scope);
  if (
    !runtime.verify_identity_signature(
      senderKey,
      groupHistoryCopyStatement(manifest),
      base64(signature, pilotSignatureBytes),
    ) ||
    bytes.length !== manifest.ciphertext.bytes ||
    (await bytesHash(bytes)) !== manifest.ciphertext.hash
  )
    throw new Error('Protected group history copy differs.');
  return manifest;
}

async function openMessageText(
  key: CryptoKey,
  epoch: GroupArchiveScope,
  manifest: GroupHistoryCopyManifest,
  bytes: Bytes,
) {
  const plain = await openAuthenticatedBytes(
    key,
    bytes,
    groupHistoryCopyContext(epoch, manifest.scope),
  );
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(plain);
  } finally {
    plain.fill(0);
  }
}

export async function openGroupHistoryCopy(
  input: CopyInput & { epoch: GroupArchiveEpoch },
): Promise<string> {
  const { epoch, bytes } = input;
  const manifest = await verifiedCopy(input, epoch.scope);
  if (!groupHistoryHasLive(manifest))
    return openMessageText(epoch.key, epoch.scope, manifest, bytes);
  const raw = await openAuthenticatedBytes(
    epoch.key,
    base64(manifest.wrappedKey, 60),
    groupHistoryKeyContext(epoch.scope, manifest.scope),
  );
  try {
    return await openMessageText(
      await importMessageKey(raw),
      epoch.scope,
      manifest,
      bytes,
    );
  } finally {
    raw.fill(0);
  }
}

/** The live group needs the authenticated epoch metadata and its MLS state,
 * independently of the recipient's recovery or offline archive key. */
export async function openLiveGroupHistoryCopy(
  input: CopyInput & {
    epoch: GroupArchiveScope;
    device: Pick<OpenMlsDevice, 'session_id' | 'receive_from'>;
  },
): Promise<string> {
  const { epoch, bytes, device, senderKey } = input;
  const manifest = await verifiedCopy(input, epoch);
  if (
    !groupHistoryHasLive(manifest) ||
    encode(device.session_id()) !== manifest.live.mlsId
  )
    throw new Error('Protected group live session differs.');
  const received = device.receive_from(
    base64(manifest.live.packet, 48 * 1024),
    memberIdentity({
      accountId: manifest.scope.sender,
      deviceId: manifest.scope.device,
    }),
    senderKey,
  );
  try {
    const payload = object(
      JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(received),
      ) as unknown,
    );
    const header = groupHistoryHeader(manifest);
    keys(payload, [
      'scope',
      'ciphertext',
      'key',
      ...(header ? ['headerHash'] : []),
    ]);
    if (
      canonical(payload['scope']) !== canonical(manifest.scope) ||
      canonical(payload['ciphertext']) !== canonical(manifest.ciphertext) ||
      (header && payload['headerHash'] !== (await digest(canonical(header))))
    )
      throw new Error('Live group message differs from the protected copy.');
    const raw = base64(payload['key'], 32);
    try {
      return await openMessageText(
        await importMessageKey(raw),
        epoch,
        manifest,
        bytes,
      );
    } finally {
      raw.fill(0);
    }
  } finally {
    received.fill(0);
  }
}
