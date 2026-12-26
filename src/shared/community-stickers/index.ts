import { AccountError, keys, object, uuid } from '../account/index.ts';
import { communityBoolean } from '../communities/index.ts';
import {
  publicStickerIds,
  publicStickerLimits,
} from '../public-stickers/index.ts';

/**
 * The sticker pack of a community (owner, 26/12/2026): its owner and
 * moderators choose up to 30 stickers, and followers add it to their panel.
 */
export interface CommunityStickerPack {
  community: string;
  name: string;
  /** Stickers anyone can see now, in the order they were added. */
  stickers: string[];
  /** Still under review or refused; listed only for who manages the pack. */
  waiting: string[];
  manages: boolean;
  following: boolean;
  added: boolean;
}
export const communityPackListLimit = 100;

export function communityStickerPack(value: unknown): CommunityStickerPack {
  const data = object(value);
  keys(data, [
    'community',
    'name',
    'stickers',
    'waiting',
    'manages',
    'following',
    'added',
  ]);
  const name = data['name'];
  if (typeof name !== 'string' || !name || name.length > 100)
    throw new AccountError(400, 'Invalid pack.');
  return {
    community: uuid(data['community']),
    name,
    stickers: publicStickerIds(data['stickers'], publicStickerLimits.perPack),
    waiting: publicStickerIds(data['waiting'], publicStickerLimits.perPack),
    manages: communityBoolean(data['manages']),
    following: communityBoolean(data['following']),
    added: communityBoolean(data['added']),
  };
}
export function communityStickerPacks(value: unknown): CommunityStickerPack[] {
  const data = object(value);
  keys(data, ['items']);
  const items = data['items'];
  if (!Array.isArray(items) || items.length > communityPackListLimit)
    throw new AccountError(400, 'Invalid pack list.');
  return items.map(communityStickerPack);
}
