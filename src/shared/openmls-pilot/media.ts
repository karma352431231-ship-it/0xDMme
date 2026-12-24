import { AccountError, keys, object } from '../account/index.ts';
import { attachmentRefs, chatFileLimit } from '../attachments/index.ts';
import type { AttachmentRef } from '../attachments/index.ts';
import { canonical, digest } from '../devices/index.ts';
import { conversationScope, draft08PilotSuite, encodedBytes } from './index.ts';
import type { ConversationScope } from './index.ts';

// Only the encrypted descriptor belongs here. File parts use the existing
// upload limits; a full descriptor includes a caption and every part hash.
export const protectedMediaBytes = 64 * 1024;

export interface ProtectedMediaBlock {
  version: 1;
  scope: ConversationScope;
  refs: AttachmentRef[];
  ciphertext: string;
}

export function protectedMediaBlock(input: unknown): ProtectedMediaBlock {
  const data = object(input);
  keys(data, ['version', 'scope', 'refs', 'ciphertext']);
  const scope = conversationScope(data['scope']);
  if (data['version'] !== 1 || scope.suite !== draft08PilotSuite)
    throw new AccountError(400, 'Unsupported protected media format.');
  return {
    version: 1,
    scope,
    refs: attachmentRefs(data['refs'], chatFileLimit),
    ciphertext: encodedBytes(data['ciphertext'], protectedMediaBytes),
  };
}

export function protectedMediaHash(
  block: ProtectedMediaBlock,
): Promise<string> {
  return digest(canonical(['0xDMme protected media descriptor v1', block]));
}
