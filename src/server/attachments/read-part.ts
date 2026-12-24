import { AccountError, encode } from '../../shared/account/index.ts';
import type { AttachmentStore, ContactAuthority } from '../database/index.ts';
import type { ObjectStore } from '../object-store/index.ts';

export interface AttachmentPartRead {
  message: string;
  id: string;
  index: number;
}

/** Recheck delivery authority after object I/O, before releasing ciphertext. */
export async function readAcceptedAttachmentPart(input: {
  store: Pick<AttachmentStore, 'readable'>;
  objects: Pick<ObjectStore, 'readAttachment'>;
  authority: ContactAuthority;
  part: AttachmentPartRead;
}): Promise<{ ciphertext: string }> {
  const { store, objects, authority, part } = input;
  const ref = await store.readable(authority, part);
  const selected = ref.parts[part.index];
  if (!selected) throw new AccountError(400, 'Part does not exist.');
  const bytes = await (
    await objects.readAttachment(part.id)
  ).read(selected.hash);
  await store.readable(authority, part);
  return { ciphertext: encode(bytes) };
}
