import { AccountError, keys, object, uuid } from '../account/index.ts';
import { canonical, fingerprint } from '../devices/index.ts';
import { linkHistoryGrant } from './link-history.ts';
import type { LinkHistoryGrant } from './link-history.ts';
import type { HandleLinkRoute } from './handle-link-history.ts';
export type LinkedEphemeralKind =
  'private-once' | 'public-once' | 'group-once' | 'status';
export type LinkedEphemeralGrant = LinkHistoryGrant & {
  kind: LinkedEphemeralKind;
  route?: HandleLinkRoute;
};
export function ephemeralKind(value: unknown): LinkedEphemeralKind {
  if (
    value === 'private-once' ||
    value === 'public-once' ||
    value === 'group-once' ||
    value === 'status'
  )
    return value;
  throw new AccountError(400, 'Invalid linked ephemeral scope.');
}
export function ephemeralGrant(input: unknown): LinkedEphemeralGrant {
  const raw = object(input),
    kind = ephemeralKind(raw['kind']);
  keys(raw, [
    'kind',
    'body',
    'envelope',
    'signature',
    ...(kind === 'public-once' ? ['route'] : []),
  ]);
  const grant = linkHistoryGrant({
    body: raw['body'],
    envelope: raw['envelope'],
    signature: raw['signature'],
  });
  if (kind !== 'public-once') return { ...grant, kind };
  const route = object(raw['route']);
  keys(route, [
    'sourcePrivateDevice',
    'targetPrivateDevice',
    'handleDirectory',
  ]);
  return {
    ...grant,
    kind,
    route: {
      sourcePrivateDevice: uuid(route['sourcePrivateDevice']),
      targetPrivateDevice: uuid(route['targetPrivateDevice']),
      handleDirectory: fingerprint(route['handleDirectory']),
    },
  };
}
export function ephemeralLinkStatement(
  grant: Pick<LinkedEphemeralGrant, 'kind' | 'body' | 'route'>,
): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(
    canonical([
      '0xDMme linked ephemeral grant v1',
      grant.kind,
      grant.body,
      grant.route ?? null,
    ]),
  );
}
