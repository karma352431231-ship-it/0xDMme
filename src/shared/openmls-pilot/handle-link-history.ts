import { keys, object, uuid } from '../account/index.ts';
import { canonical, fingerprint } from '../devices/index.ts';
import { linkHistoryGrant } from './link-history.ts';
import type { LinkHistoryGrant } from './link-history.ts';
export interface HandleLinkRoute {
  sourcePrivateDevice: string;
  targetPrivateDevice: string;
  handleDirectory: string;
}
export type HandleLinkGrant = LinkHistoryGrant & { route: HandleLinkRoute };
export function handleLinkGrant(input: unknown): HandleLinkGrant {
  const raw = object(input),
    route = object(raw['route']);
  keys(raw, ['body', 'envelope', 'signature', 'route']);
  keys(route, [
    'sourcePrivateDevice',
    'targetPrivateDevice',
    'handleDirectory',
  ]);
  const grant = {
    body: raw['body'],
    envelope: raw['envelope'],
    signature: raw['signature'],
  };
  return {
    ...linkHistoryGrant(grant),
    route: {
      sourcePrivateDevice: uuid(route['sourcePrivateDevice']),
      targetPrivateDevice: uuid(route['targetPrivateDevice']),
      handleDirectory: fingerprint(route['handleDirectory']),
    },
  };
}
export function handleLinkStatement(
  route: HandleLinkRoute,
  body: LinkHistoryGrant['body'],
): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(
    canonical(['0xDMme linked handle history grant v1', route, body]),
  );
}
