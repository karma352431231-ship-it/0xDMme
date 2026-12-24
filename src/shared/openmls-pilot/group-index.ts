import { keys, object, uuid } from '../account/index.ts';
import { fingerprint } from '../devices/index.ts';
import { groupPacket } from '../group-messages/index.ts';
import type { GroupPacket } from '../group-messages/index.ts';
import { integer } from '../vault/index.ts';
import { groupHistoryMessageHeader } from './group-archive-message.ts';
import type { GroupHistoryHeader } from './group-archive-message.ts';

export interface ProtectedGroupIndexRecord extends GroupHistoryHeader {
  version: 2;
  id: string;
  groupId: string;
  archiveId: string;
  head: string;
  epoch: number;
  sender: string;
  deviceId: string;
  proofHash: string;
  protectedSequence: number;
}

export type GroupIndexPacket = GroupPacket | ProtectedGroupIndexRecord;

export function protectedGroupIndex(value: unknown): ProtectedGroupIndexRecord {
  const data = object(value);
  keys(data, [
    'version',
    'id',
    'groupId',
    'archiveId',
    'head',
    'epoch',
    'sender',
    'deviceId',
    'proofHash',
    'protectedSequence',
    'kind',
    ...(data['relation'] === undefined ? [] : ['relation']),
    ...(data['viewOnce'] === undefined ? [] : ['viewOnce']),
    ...(data['attachments'] === undefined ? [] : ['attachments']),
  ]);
  const epoch = integer(data['epoch'], 100_000);
  const protectedSequence = integer(
    data['protectedSequence'],
    Number.MAX_SAFE_INTEGER,
  );
  if (data['version'] !== 2 || !epoch || !protectedSequence)
    throw new Error('Invalid protected group message index.');
  const header = groupHistoryMessageHeader({
    kind: data['kind'],
    ...(data['relation'] === undefined ? {} : { relation: data['relation'] }),
    ...(data['viewOnce'] === undefined ? {} : { viewOnce: data['viewOnce'] }),
    ...(data['attachments'] === undefined
      ? {}
      : { attachments: data['attachments'] }),
  });
  return {
    version: 2,
    id: uuid(data['id']),
    groupId: uuid(data['groupId']),
    archiveId: uuid(data['archiveId']),
    head: fingerprint(data['head']),
    epoch,
    sender: uuid(data['sender']),
    deviceId: uuid(data['deviceId']),
    proofHash: fingerprint(data['proofHash']),
    protectedSequence,
    ...header,
  };
}

export function groupIndexPacket(value: unknown): GroupIndexPacket {
  const data = object(value);
  return data['version'] === 2 ? protectedGroupIndex(data) : groupPacket(data);
}
