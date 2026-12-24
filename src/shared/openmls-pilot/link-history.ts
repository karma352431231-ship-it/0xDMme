import { AccountError, keys, object, uuid } from '../account/index.ts';
import { canonical, fingerprint } from '../devices/index.ts';
import { encodedBytes, pilotSignatureBytes } from './index.ts';

export interface LinkHistoryBody {
  accountId: string;
  sourceDevice: string;
  targetDevice: string;
  linkDirectory: string;
  message: string;
  messageHash: string;
  keyHash: string;
  envelopeHash: string;
}
export interface LinkHistoryGrant {
  body: LinkHistoryBody;
  envelope: string;
  signature: string;
}
export function linkHistoryGrant(input: unknown): LinkHistoryGrant {
  const raw = object(input),
    body = object(raw['body']);
  keys(raw, ['body', 'envelope', 'signature']);
  keys(body, [
    'accountId',
    'sourceDevice',
    'targetDevice',
    'linkDirectory',
    'message',
    'messageHash',
    'keyHash',
    'envelopeHash',
  ]);
  const parsed = {
    accountId: uuid(body['accountId']),
    sourceDevice: uuid(body['sourceDevice']),
    targetDevice: uuid(body['targetDevice']),
    linkDirectory: fingerprint(body['linkDirectory']),
    message: uuid(body['message']),
    messageHash: fingerprint(body['messageHash']),
    keyHash: fingerprint(body['keyHash']),
    envelopeHash: fingerprint(body['envelopeHash']),
  };
  if (parsed.sourceDevice === parsed.targetDevice)
    throw new AccountError(400, 'Invalid linked history destination.');
  return {
    body: parsed,
    envelope: encodedBytes(raw['envelope'], 2048),
    signature: encodedBytes(raw['signature'], pilotSignatureBytes, true),
  };
}
export function linkHistoryStatement(
  body: LinkHistoryBody,
): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(
    canonical(['0xDMme linked direct history grant v1', body]),
  );
}
