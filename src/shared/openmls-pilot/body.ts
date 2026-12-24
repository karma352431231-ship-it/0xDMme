import { AccountError, keys, object } from '../account/index.ts';
import { canonical, digest } from '../devices/index.ts';
import { conversationScope, draft08PilotSuite, encodedBytes } from './index.ts';
import type { ConversationScope } from './index.ts';

export type ProtectedBodyKind = 'text' | 'profile';
export const protectedBodyTextLimit = 3_000_000;
export const protectedBodyProfileLimit = 4_100_000;
export const protectedBodyCipherLimit = protectedBodyProfileLimit + 64;
export interface ProtectedBodyBlock {
  version: 1;
  scope: ConversationScope;
  kind: ProtectedBodyKind;
  ciphertext: string;
}
export function protectedBodyKind(value: unknown): ProtectedBodyKind {
  if (value !== 'text' && value !== 'profile')
    throw new AccountError(400, 'Invalid protected message body kind.');
  return value;
}
export function protectedBodyBlock(input: unknown): ProtectedBodyBlock {
  const data = object(input);
  keys(data, ['version', 'scope', 'kind', 'ciphertext']);
  const scope = conversationScope(data['scope']);
  const kind = protectedBodyKind(data['kind']);
  if (data['version'] !== 1 || scope.suite !== draft08PilotSuite)
    throw new AccountError(400, 'Unsupported protected message body.');
  return {
    version: 1,
    scope,
    kind,
    ciphertext: encodedBytes(
      data['ciphertext'],
      (kind === 'profile'
        ? protectedBodyProfileLimit
        : protectedBodyTextLimit) + 64,
    ),
  };
}
export function protectedBodyHash(block: ProtectedBodyBlock): Promise<string> {
  return digest(canonical(['0xDMme protected message body v1', block]));
}
