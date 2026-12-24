import { keys, object } from '../../shared/account/index.ts';
import { groupTextBytes } from '../../shared/group-messages/index.ts';
import { messagePresentation } from '../../shared/message-presentation/index.ts';
import type { MessagePresentation } from '../../shared/message-presentation/index.ts';

const encoder = new TextEncoder();

export function encodeProtectedGroupContent(
  text: string,
  presentation: MessagePresentation,
): string {
  if (!text || encoder.encode(text).length > groupTextBytes)
    throw new Error('Protected group content exceeds the group limit.');
  const metadata = JSON.stringify({ version: 1, ...presentation });
  if (encoder.encode(metadata).length + 1 > 256)
    throw new Error('Protected group message presentation exceeds its limit.');
  return `${metadata}\n${text}`;
}

export function decodeProtectedGroupContent(
  value: string,
): { text: string } & MessagePresentation {
  const edge = value.indexOf('\n');
  if (edge < 1 || edge >= 256)
    throw new Error('Protected group presentation differs.');
  const raw = object(JSON.parse(value.slice(0, edge)));
  keys(raw, [
    'version',
    ...(raw['sentAt'] === undefined ? [] : ['sentAt']),
    ...(raw['contentFormat'] === undefined ? [] : ['contentFormat']),
  ]);
  const text = value.slice(edge + 1);
  if (!text || encoder.encode(text).length > groupTextBytes)
    throw new Error('Protected group content exceeds the group limit.');
  return { text, ...messagePresentation(raw) };
}
