import { AccountError, base64, keys, object, uuid } from '../account/index.ts';
import { canonical } from '../devices/index.ts';

/** The only format accepted; its name is part of every signed scope. */
export const pilotSuite = 'openmls-draft-0020-v1';
export type PilotSuite = typeof pilotSuite;
export const pilotPath = '/api/account/openmls-pilot';
export const pilotLargePath = '/api/account/openmls-pilot/content';
export const pilotLargeBodyLimit = 7_500_000;
// The versioned pilot supports a base64-encoded 768 KiB Welcome, a 48 KiB
// application packet and a bounded protected copy in one request.
export const pilotBodyLimit = 1_350_000;
export const pilotPublicKeyBytes = 1312;
export const pilotSignatureBytes = 2420;
/** The server's answer to a device authorized only by a wallet. */
export const recoveryProofRequired =
  'Messaging recovery code proof is required.';

/** The answer to a client that still sends the earlier formats for a protected
 * account. Every published version can show this text, also the ones older than
 * protection itself. */
export const newVersionRequired = 'A new version is ready.';

export interface ConversationScope {
  suite: PilotSuite;
  id: string;
  senderAccount: string;
  senderDevice: string;
  recipientAccount: string;
}

export interface DirectScope extends ConversationScope {
  recipientDevice: string;
}

interface EncodedArchiveContent {
  ciphertext: string;
  signature: string;
}

export interface ArchiveEnvelopes<Envelope> {
  sender: Envelope;
  recipient: Envelope;
}

export type EncodedConversationArchive = EncodedArchiveContent & {
  version: 2;
  envelopes: ArchiveEnvelopes<string>;
};
export type EncodedArchive =
  (EncodedArchiveContent & { envelope: string }) | EncodedConversationArchive;

export interface PilotPacket {
  scope: DirectScope;
  welcome: string | null;
  message: string;
  archive: EncodedArchive;
}

export interface CapsuleReference {
  suite: PilotSuite;
  accountId: string;
  id: string;
  epoch: 1;
  salt: string;
  identityKey: string;
  archiveKey: string;
  block: { bytes: number; hash: string };
}

export interface EnrollmentBody {
  accountId: string;
  capsuleId: string;
  challenge: string;
  deviceId: string;
  deviceKey: string;
}

export function conversationScope(input: unknown): ConversationScope {
  const data = object(input);
  keys(data, [
    'suite',
    'id',
    'senderAccount',
    'senderDevice',
    'recipientAccount',
  ]);
  return {
    suite: parsePilotSuite(data['suite']),
    id: uuid(data['id']),
    senderAccount: uuid(data['senderAccount']),
    senderDevice: uuid(data['senderDevice']),
    recipientAccount: uuid(data['recipientAccount']),
  };
}

export function parsePilotSuite(value: unknown): PilotSuite {
  if (value === pilotSuite) return value;
  throw new AccountError(400, 'Invalid experimental suite.');
}

export function encodedBytes(
  value: unknown,
  limit: number,
  exact = false,
): string {
  const bytes = base64(value, limit);
  if (!bytes.length || (exact && bytes.length !== limit))
    throw new AccountError(400, 'Invalid packet size.');
  return String(value);
}

export function encodedArchive(
  input: unknown,
  scope: ConversationScope,
): EncodedArchive {
  const archive = object(input);
  const common = {
    ciphertext: encodedBytes(archive['ciphertext'], 16 * 1024),
    signature: encodedBytes(archive['signature'], pilotSignatureBytes, true),
  };
  if (archive['version'] === 2) {
    keys(archive, ['version', 'ciphertext', 'envelopes', 'signature']);
    if (scope.senderAccount === scope.recipientAccount)
      throw new AccountError(400, 'Invalid experimental archive participants.');
    const envelopes = object(archive['envelopes']);
    keys(envelopes, ['sender', 'recipient']);
    return {
      ...common,
      version: 2,
      envelopes: {
        sender: encodedBytes(envelopes['sender'], 2048),
        recipient: encodedBytes(envelopes['recipient'], 2048),
      },
    };
  }
  keys(archive, ['ciphertext', 'envelope', 'signature']);
  return { ...common, envelope: encodedBytes(archive['envelope'], 2048) };
}

export function enrollmentBody(input: unknown): EnrollmentBody {
  const data = object(input);
  keys(data, ['accountId', 'capsuleId', 'challenge', 'deviceId', 'deviceKey']);
  return {
    accountId: uuid(data['accountId']),
    capsuleId: uuid(data['capsuleId']),
    challenge: uuid(data['challenge']),
    deviceId: uuid(data['deviceId']),
    deviceKey: encodedBytes(data['deviceKey'], pilotPublicKeyBytes, true),
  };
}

export function recoveryStatement(
  body: EnrollmentBody,
): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(
    canonical(['0xDMme experimental recovery device v1', body]),
  );
}
