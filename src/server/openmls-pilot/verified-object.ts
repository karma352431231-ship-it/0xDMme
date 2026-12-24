import { createHash } from 'node:crypto';
import { AccountError } from '../../shared/account/index.ts';
import type { AttachmentRef } from '../../shared/attachments/index.ts';

type StoredPart = { position: number; payload: Buffer };
const digestBatch = 8;

/** Verify the complete immutable object without holding its authority lock. */
export async function verifyStoredObject(
  ref: AttachmentRef,
  read: (position: number, limit: number) => Promise<StoredPart[]>,
): Promise<void> {
  const digest = createHash('sha256');
  let position = 0;
  while (position < ref.parts.length) {
    const rows = await read(position, digestBatch);
    if (!rows.length)
      throw new AccountError(
        409,
        'Experimental protected object has missing parts.',
      );
    for (const row of rows) {
      if (row.position !== position++)
        throw new AccountError(
          409,
          'Experimental protected object has missing parts.',
        );
      digest.update(row.payload);
    }
  }
  if (digest.digest('hex') !== ref.hash)
    throw new AccountError(400, 'Experimental protected object hash differs.');
}
