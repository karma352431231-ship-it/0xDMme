import { socialAttachment } from '../../shared/social-media/index.ts';
import type { SocialMedia } from '../../shared/social-media/index.ts';
import { base64, encode, keys, object } from '../../shared/account/index.ts';
import { attachmentContent } from '../../shared/attachments/index.ts';
import type { AttachmentContent } from '../../shared/attachments/index.ts';
import { canonical, fingerprint } from '../../shared/devices/index.ts';
import type { ConversationScope } from '../../shared/openmls-pilot/index.ts';
import { draft08PilotSuite } from '../../shared/openmls-pilot/index.ts';
import {
  protectedMediaBlock,
  protectedMediaBytes,
  protectedMediaHash,
} from '../../shared/openmls-pilot/media.ts';
import type { ProtectedMediaBlock } from '../../shared/openmls-pilot/media.ts';
import { bytesHash } from '../../shared/vault/index.ts';
import { openBlock, sealBlock } from '../vault-crypto/index.ts';
import type { Bytes } from './bindings.ts';

const ticketKind = '0xDMme protected media key v1';
const keyBytes = 32;
const ticketLimit = 256;

function context(scope: ConversationScope) {
  return { accountId: scope.senderAccount, id: scope.id, epoch: 1 };
}

function references({ file, thumbnail }: AttachmentContent) {
  return thumbnail ? [file.ref, thumbnail.ref] : [file.ref];
}

function importMediaKey(raw: Bytes, usage: 'encrypt' | 'decrypt') {
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, [usage]);
}

/** Keep the ticket inside the protected message. The block may travel with the
 * upload references because it contains no descriptor or file key in clear. */
export async function sealProtectedMedia(
  scope: ConversationScope,
  input: AttachmentContent,
  social?: SocialMedia,
): Promise<{ block: ProtectedMediaBlock; ticket: string }> {
  if (scope.suite !== draft08PilotSuite)
    throw new Error('Protected media requires the draft-08 suite.');
  const content = social
    ? socialAttachment(input, social)
    : attachmentContent(input);
  const raw = crypto.getRandomValues(new Uint8Array(keyBytes));
  try {
    const cipher = await sealBlock(
      await importMediaKey(raw, 'encrypt'),
      context(scope),
      JSON.stringify(content),
    );
    const block = protectedMediaBlock({
      version: 1,
      scope,
      refs: references(content),
      ciphertext: encode(cipher),
    });
    return {
      block,
      ticket: JSON.stringify({
        kind: ticketKind,
        hash: await protectedMediaHash(block),
        key: encode(raw),
      }),
    };
  } finally {
    raw.fill(0);
  }
}

/** The caller opens the ticket through the authenticated live or archive path
 * before asking the attachment owner to use the decrypted descriptor. */
export async function openProtectedMedia(input: {
  scope: ConversationScope;
  ticket: string;
  block: unknown;
  social?: SocialMedia;
}): Promise<AttachmentContent> {
  if (input.ticket.length > ticketLimit)
    throw new Error('Invalid protected media ticket.');
  const block = protectedMediaBlock(input.block);
  const ticket = object(JSON.parse(input.ticket) as unknown);
  keys(ticket, ['kind', 'hash', 'key']);
  if (
    ticket['kind'] !== ticketKind ||
    canonical(block.scope) !== canonical(input.scope) ||
    fingerprint(ticket['hash']) !== (await protectedMediaHash(block))
  )
    throw new Error('Protected media does not match the message.');
  const raw = base64(ticket['key'], keyBytes);
  try {
    if (raw.length !== keyBytes)
      throw new Error('Invalid protected media key.');
    const bytes = base64(block.ciphertext, protectedMediaBytes);
    const plaintext = await openBlock(
      await importMediaKey(raw, 'decrypt'),
      {
        ...context(input.scope),
        block: { bytes: bytes.length, hash: await bytesHash(bytes) },
      },
      bytes,
    );
    const decoded = JSON.parse(plaintext) as unknown;
    const content = input.social
      ? socialAttachment(decoded, input.social)
      : attachmentContent(decoded);
    if (canonical(references(content)) !== canonical(block.refs))
      throw new Error('Protected media upload references do not match.');
    return content;
  } finally {
    raw.fill(0);
  }
}
