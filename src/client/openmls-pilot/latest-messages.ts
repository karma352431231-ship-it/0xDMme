import { object, uuid } from '../../shared/account/index.ts';

export interface LatestMessage {
  peer: string;
  id: string;
  /** Moves when the message changes, or when another one takes its place. */
  revision: string;
  /** No message in the earlier format follows this one. */
  newest: boolean;
}

export function latestMessages(value: unknown): LatestMessage[] {
  const items = object(value)['items'];
  if (!Array.isArray(items) || items.length > 16)
    throw new Error('The protected conversation list is invalid.');
  return items.map((raw: unknown) => {
    const { peer, id, revision, newest } = object(raw);
    if (typeof revision !== 'string' || !/^\d{1,19}$/u.test(revision))
      throw new Error('The protected conversation list is invalid.');
    return {
      peer: uuid(peer),
      id: uuid(id),
      revision,
      newest: newest === true,
    };
  });
}
