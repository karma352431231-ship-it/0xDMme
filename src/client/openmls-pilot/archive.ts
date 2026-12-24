import { canonical } from '../../shared/devices/index.ts';
import type {
  ArchiveEnvelopes,
  ConversationScope,
} from '../../shared/openmls-pilot/index.ts';
import type { ArchiveDevice } from '../../shared/openmls-pilot/archive-access.ts';
import { bytesHash } from '../../shared/vault/index.ts';
import { openBlock, sealBlock } from '../vault-crypto/index.ts';
import { archiveReader, requireRuntimeSuite } from './archive-formats.ts';
import type { Bytes, OpenMlsBindings, OpenMlsDevice } from './bindings.ts';
import type { DirectScope } from './direct.ts';

interface ArchiveContent {
  scope: ConversationScope;
  ciphertext: Bytes;
}

type RecipientArchive = ArchiveContent & { envelope: Bytes };
export type ConversationArchive = ArchiveContent & {
  version: 2;
  envelopes: ArchiveEnvelopes<Bytes>;
};
type UnsignedArchive = RecipientArchive | ConversationArchive;
export type DirectArchive = UnsignedArchive & { signature: Bytes };

const encoder = new TextEncoder();
const vaultScope = (scope: ConversationScope, duplex: boolean) => ({
  accountId: duplex ? scope.senderAccount : scope.recipientAccount,
  id: scope.id,
  epoch: 1,
});
const legacyContext = (scope: ConversationScope) =>
  encoder.encode(canonical(['0xDMme experimental direct archive', scope]));
const accountContext = (scope: ConversationScope, accountId: string) =>
  encoder.encode(
    canonical(['0xDMme experimental direct archive v2', scope, accountId]),
  );

const deviceContext = (
  scope: ConversationScope,
  { accountId, deviceId }: ArchiveDevice,
) =>
  encoder.encode(
    canonical([
      '0xDMme experimental device archive v1',
      scope,
      accountId,
      deviceId,
    ]),
  );

function accountRole(
  scope: ConversationScope,
  accountId: string,
): keyof ArchiveEnvelopes<Bytes> {
  if (scope.senderAccount !== scope.recipientAccount) {
    if (scope.senderAccount === accountId) return 'sender';
    if (scope.recipientAccount === accountId) return 'recipient';
  }
  throw new Error('Experimental archive account mismatch');
}

export function archiveAllowsAccount(
  archive: DirectArchive,
  scope: ConversationScope,
  accountId: string,
): boolean {
  return (
    scope.recipientAccount === accountId ||
    ('version' in archive && scope.senderAccount === accountId)
  );
}

async function archiveProof(record: UnsignedArchive): Promise<Bytes> {
  if ('version' in record) {
    const [ciphertext, sender, recipient] = await Promise.all([
      bytesHash(record.ciphertext),
      bytesHash(record.envelopes.sender),
      bytesHash(record.envelopes.recipient),
    ]);
    return encoder.encode(
      canonical([
        '0xDMme experimental archive proof v2',
        record.scope,
        ciphertext,
        sender,
        recipient,
      ]),
    );
  }
  const [ciphertext, envelope] = await Promise.all([
    bytesHash(record.ciphertext),
    bytesHash(record.envelope),
  ]);
  return encoder.encode(
    canonical([
      '0xDMme experimental archive proof',
      record.scope,
      ciphertext,
      envelope,
    ]),
  );
}

function contentKey(raw: Bytes): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, [
    'decrypt',
    'encrypt',
  ]);
}

export async function archiveDirectText(input: {
  runtime: OpenMlsBindings;
  sender: OpenMlsDevice;
  recipientKey: Bytes;
  scope: DirectScope;
  text: string;
}): Promise<RecipientArchive & { signature: Bytes }> {
  const { runtime, sender, recipientKey, scope, text } = input;
  requireRuntimeSuite(runtime, scope.suite);
  const raw = crypto.getRandomValues(new Uint8Array(32));
  try {
    const ciphertext = await sealBlock(
      await contentKey(raw),
      vaultScope(scope, false),
      text,
    );
    const envelope = runtime.seal_archive_key(
      recipientKey,
      legacyContext(scope),
      raw,
    );
    const record = { scope, ciphertext, envelope };
    return {
      ...record,
      signature: sender.sign_statement(await archiveProof(record)),
    };
  } finally {
    raw.fill(0);
  }
}

interface ConversationText {
  runtime: OpenMlsBindings;
  sender: OpenMlsDevice;
  archiveKeys: ArchiveEnvelopes<Bytes>;
  scope: ConversationScope;
  text: string;
}

async function sealConversation(
  input: ConversationText,
  raw: Bytes,
): Promise<ConversationArchive & { signature: Bytes }> {
  const { runtime, sender, archiveKeys, scope, text } = input;
  requireRuntimeSuite(runtime, scope.suite);
  if (scope.senderAccount === scope.recipientAccount)
    throw new Error('Experimental archive requires two distinct accounts');
  const record: ConversationArchive = {
    version: 2,
    scope,
    ciphertext: await sealBlock(
      await contentKey(raw),
      vaultScope(scope, true),
      text,
    ),
    envelopes: {
      sender: runtime.seal_archive_key(
        archiveKeys.sender,
        accountContext(scope, scope.senderAccount),
        raw,
      ),
      recipient: runtime.seal_archive_key(
        archiveKeys.recipient,
        accountContext(scope, scope.recipientAccount),
        raw,
      ),
    },
  };
  return {
    ...record,
    signature: sender.sign_statement(await archiveProof(record)),
  };
}

export async function archiveConversationText(input: ConversationText) {
  const raw = crypto.getRandomValues(new Uint8Array(32));
  try {
    return await sealConversation(input, raw);
  } finally {
    raw.fill(0);
  }
}

export async function archiveTextForDevices(
  input: ConversationText,
  devices: readonly { device: ArchiveDevice; key: Bytes }[],
) {
  const raw = crypto.getRandomValues(new Uint8Array(32));
  try {
    const archive = await sealConversation(input, raw);
    const envelopes = devices.map(({ device, key }) =>
      input.runtime.seal_archive_key(
        key,
        deviceContext(input.scope, device),
        raw,
      ),
    );
    return { archive, envelopes };
  } finally {
    raw.fill(0);
  }
}

function archiveEnvelope(
  record: UnsignedArchive,
  accountId: string,
): { envelope: Bytes; context: Bytes } {
  const { scope } = record;
  if ('version' in record)
    return {
      envelope: record.envelopes[accountRole(scope, accountId)],
      context: accountContext(scope, accountId),
    };
  return { envelope: record.envelope, context: legacyContext(scope) };
}

export async function readDirectArchive(input: {
  runtime: OpenMlsBindings;
  seed: Bytes;
  senderKey: Bytes;
  expected: ConversationScope;
  record: DirectArchive;
  accountId?: string;
}): Promise<string> {
  const {
    runtime,
    seed,
    senderKey,
    expected,
    record,
    accountId = expected.recipientAccount,
  } = input;
  if (
    canonical(record.scope) !== canonical(expected) ||
    !archiveAllowsAccount(record, expected, accountId) ||
    record.ciphertext.length > 16 * 1024 ||
    ('version' in record
      ? record.envelopes.sender.length > 2048 ||
        record.envelopes.recipient.length > 2048
      : record.envelope.length > 2048)
  ) {
    throw new Error('Experimental archive scope or size mismatch');
  }
  if (
    !runtime.verify_identity_signature(
      senderKey,
      await archiveProof(record),
      record.signature,
    )
  ) {
    throw new Error('Experimental archive signature rejected');
  }
  const { envelope, context } = archiveEnvelope(record, accountId);
  const reader = await archiveReader(runtime, record.scope.suite);
  const raw = reader.open_archive_key(seed, context, envelope);
  return openArchivedContent(raw, record);
}

/** The caller verifies the signed publication and device grant before opening. */
export function openArchiveForDevice(input: {
  reader: Pick<OpenMlsBindings, 'open_archive_key'>;
  device: ArchiveDevice;
  seed: Bytes;
  envelope: Bytes;
  record: ConversationArchive;
}): Promise<string> {
  const { reader, device, seed, envelope, record } = input;
  const raw = reader.open_archive_key(
    seed,
    deviceContext(record.scope, device),
    envelope,
  );
  return openArchivedContent(raw, record);
}

async function openArchivedContent(
  raw: Bytes,
  record: UnsignedArchive,
): Promise<string> {
  try {
    return await openBlock(
      await contentKey(raw),
      {
        ...vaultScope(record.scope, 'version' in record),
        block: {
          bytes: record.ciphertext.length,
          hash: await bytesHash(record.ciphertext),
        },
      },
      record.ciphertext,
    );
  } finally {
    raw.fill(0);
  }
}

/** Rewrap only one accepted message key. The provisioned device never receives
 * the source device seed or the independent account root. */
export async function rewrapLinkedArchive(input: {
  runtime: OpenMlsBindings;
  record: ConversationArchive;
  source: ArchiveDevice;
  seed: Bytes;
  envelope?: Bytes;
  linked?: boolean;
  target: ArchiveDevice;
  targetKey: Bytes;
}): Promise<Bytes> {
  const { runtime, record, source, seed, envelope, target, targetKey } = input;
  const reader = input.linked
    ? runtime
    : await archiveReader(runtime, record.scope.suite);
  const sourceCopy = envelope
    ? { envelope, context: deviceContext(record.scope, source) }
    : archiveEnvelope(record, source.accountId);
  const raw = reader.open_archive_key(
    seed,
    sourceCopy.context,
    sourceCopy.envelope,
  );
  try {
    return runtime.seal_archive_key(
      targetKey,
      deviceContext(record.scope, target),
      raw,
    );
  } finally {
    raw.fill(0);
  }
}
