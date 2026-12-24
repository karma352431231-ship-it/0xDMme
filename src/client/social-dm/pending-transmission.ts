import { object, uuid } from '../../shared/account/index.ts';
import { canonical, digest } from '../../shared/devices/index.ts';
import type { MessageRelation } from '../../shared/daily/index.ts';
import type { MessagePacket } from '../../shared/messages/index.ts';
import { socialPacket } from '../../shared/social-dm/index.ts';
import {
  localGet,
  localPut,
  localDelete,
  openLocal,
  sealLocal,
} from '../message-storage/index.ts';
import type { LocalCipher } from '../message-storage/index.ts';
import type { SocialContext } from './crypto-context.ts';

/** Owns the persisted non-FIFO action or older single-message draft. Its ID
 * stays stable across a lost protected publication response. */
export async function pendingTransmission(
  context: SocialContext,
  input: { peer: string; text: string; id: string; relation?: MessageRelation },
) {
  const { peer, text, id, relation } = input,
    { authority, privateAuthority } = context;
  const name = relation
    ? `${relation.type === 'edit' ? 'dm-edit' : 'dm-react'}:${peer}:${relation.id}`
    : `dm-send:${peer}`;
  const scope = `${privateAuthority.session.accountId}:${privateAuthority.session.deviceId}`;
  const hash = await digest(
    canonical(
      relation
        ? [authority.session.accountId, peer, text, relation]
        : [authority.session.accountId, peer, text],
    ),
  );
  const { held, packet, message } = await readPending(context, {
    scope,
    name,
    hash,
    id,
  });
  const persist = async (value: Record<string, unknown>) => {
    const row = await sealLocal(
      privateAuthority,
      crypto.randomUUID(),
      JSON.stringify(value),
    );
    await localPut(scope, name, row, row.bytes.length + 512);
  };
  if (context.protected && !held)
    await persist({ hash, id: message, peer, text });
  return {
    id: message,
    packet,
    preserve: (value: MessagePacket) => persist({ hash, packet: value, text }),
    clear: () => localDelete(scope, name),
  };
}

async function readPending(
  context: SocialContext,
  input: {
    scope: string;
    name: string;
    hash: string;
    id: string;
  },
) {
  const old = await localGet<LocalCipher>(input.scope, input.name);
  const held = old
    ? object(
        JSON.parse(await openLocal(context.privateAuthority, old)) as unknown,
      )
    : null;
  if (held && held['hash'] !== input.hash)
    throw new Error(
      'A send is pending with different text. Resume the original text before sending a change.',
    );
  const packet = held?.['packet'] ? socialPacket(held['packet']) : null;
  const message = packet?.id ?? (held?.['id'] ? uuid(held['id']) : input.id);
  return { held, packet, message };
}
