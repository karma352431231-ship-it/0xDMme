import { base64, encode, keys, object } from '../../shared/account/index.ts';
import { canonical, fingerprint } from '../../shared/devices/index.ts';
import type { ConversationScope } from '../../shared/openmls-pilot/index.ts';
import {
  protectedBodyBlock,
  protectedBodyCipherLimit,
  protectedBodyHash,
  protectedBodyProfileLimit,
  protectedBodyTextLimit,
} from '../../shared/openmls-pilot/body.ts';
import type {
  ProtectedBodyBlock,
  ProtectedBodyKind,
} from '../../shared/openmls-pilot/body.ts';
import {
  openAuthenticatedBytes,
  sealAuthenticatedBytes,
} from '../vault-crypto/index.ts';

function context(scope: ConversationScope, kind: ProtectedBodyKind) {
  return new TextEncoder().encode(
    canonical(['0xDMme protected message body key v1', scope, kind]),
  );
}
export async function sealProtectedBody(
  scope: ConversationScope,
  kind: ProtectedBodyKind,
  text: string,
): Promise<{ body: ProtectedBodyBlock; ticket: string }> {
  const bytes = new TextEncoder().encode(text);
  const raw = crypto.getRandomValues(new Uint8Array(32));
  try {
    if (
      !bytes.length ||
      bytes.length >
        (kind === 'profile'
          ? protectedBodyProfileLimit
          : protectedBodyTextLimit)
    )
      throw new Error('Protected message body exceeds the limit.');
    const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, [
      'encrypt',
    ]);
    const ciphertext = await sealAuthenticatedBytes(
      key,
      bytes,
      context(scope, kind),
    );
    const body = protectedBodyBlock({
      version: 1,
      scope,
      kind,
      ciphertext: encode(ciphertext),
    });
    return {
      body,
      ticket: JSON.stringify({
        kind: '0xDMme protected body ticket v1',
        hash: await protectedBodyHash(body),
        key: encode(raw),
      }),
    };
  } finally {
    bytes.fill(0);
    raw.fill(0);
  }
}
export async function openProtectedBody(
  scope: ConversationScope,
  body: ProtectedBodyBlock,
  ticket: string,
): Promise<string> {
  if (ticket.length > 256)
    throw new Error('Protected message body ticket differs.');
  const data = object(JSON.parse(ticket) as unknown);
  keys(data, ['kind', 'hash', 'key']);
  if (
    data['kind'] !== '0xDMme protected body ticket v1' ||
    canonical(scope) !== canonical(body.scope) ||
    fingerprint(data['hash']) !== (await protectedBodyHash(body))
  )
    throw new Error('Protected message body differs.');
  const raw = base64(data['key'], 32);
  try {
    const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, [
      'decrypt',
    ]);
    const bytes = await openAuthenticatedBytes(
      key,
      base64(body.ciphertext, protectedBodyCipherLimit),
      context(scope, body.kind),
    );
    try {
      if (
        !bytes.length ||
        bytes.length >
          (body.kind === 'profile'
            ? protectedBodyProfileLimit
            : protectedBodyTextLimit)
      )
        throw new Error('Protected message body exceeds the limit.');
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } finally {
      bytes.fill(0);
    }
  } finally {
    raw.fill(0);
  }
}
