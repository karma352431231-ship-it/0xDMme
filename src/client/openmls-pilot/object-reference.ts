import { AccountError } from '../../shared/account/index.ts';
import { partLimit } from '../../shared/attachments/index.ts';
import type { AttachmentRef } from '../../shared/attachments/index.ts';
import { bytesHash } from '../../shared/vault/index.ts';
import type { Bytes } from './bindings.ts';

export function protectedObjectPart(bytes: Bytes, index: number): Bytes {
  return bytes.subarray(index * partLimit, (index + 1) * partLimit);
}

export async function describeProtectedObject(
  bytes: Bytes,
  maximum: number,
): Promise<AttachmentRef> {
  if (!bytes.length || bytes.length > maximum)
    throw new AccountError(400, 'Invalid protected object size.');
  const parts: AttachmentRef['parts'] = [];
  for (let index = 0; index * partLimit < bytes.length; index++) {
    const part = protectedObjectPart(bytes, index);
    parts.push({ bytes: part.length, hash: await bytesHash(part) });
  }
  return {
    id: crypto.randomUUID(),
    bytes: bytes.length,
    hash: await bytesHash(bytes),
    parts,
  };
}
