import { AccountError, keys, object, uuid } from '../account/index.ts';
import { canonical, digest, fingerprint } from '../devices/index.ts';
import type { GroupEvent } from '../groups/index.ts';
import { integer } from '../vault/index.ts';
import { encodedBytes } from './index.ts';

export const groupPilotMaterialPageSize = 8;

export interface GroupDirectory {
  accountId: string;
  head: string;
}

export interface GroupDeviceCursor {
  accountId: string;
  deviceId: string;
}

export interface GroupMlsScope {
  groupId: string;
  head: string;
}

export function groupPilotDirectory(value: unknown): GroupDirectory {
  const data = object(value);
  keys(data, ['accountId', 'head']);
  return {
    accountId: uuid(data['accountId']),
    head: fingerprint(data['head']),
  };
}

export function groupDeviceCursor(raw: unknown): GroupDeviceCursor | null {
  if (raw === null) return null;
  const value = object(raw);
  keys(value, ['accountId', 'deviceId']);
  return {
    accountId: uuid(value['accountId']),
    deviceId: uuid(value['deviceId']),
  };
}

export function groupAudienceCut(
  scope: GroupMlsScope,
  state: Pick<GroupEvent, 'members'>,
  directories: readonly GroupDirectory[],
): Promise<string> {
  const participants = state.members.map(({ accountId }) => accountId).sort();
  if (
    directories.length !== participants.length ||
    directories.some(
      ({ accountId }, index) => accountId !== participants[index],
    )
  )
    throw new AccountError(
      409,
      'Experimental group directory audience differs from membership.',
    );
  return digest(
    canonical([
      '0xDMme group MLS audience v1',
      scope.groupId,
      scope.head,
      directories,
    ]),
  );
}

export interface GroupMlsSessionSummary {
  id: string;
  sequence: number;
  mlsId: string;
  version: 1 | 2 | 3;
  hasAuthorizedMembers: boolean;
}

export function groupMlsSessionSummary(
  input: unknown,
): GroupMlsSessionSummary | null {
  if (input === null) return null;
  const data = object(input);
  keys(data, ['id', 'sequence', 'mlsId', 'version', 'hasAuthorizedMembers']);
  const version = data['version'];
  const authorized = data['hasAuthorizedMembers'];
  const sequence = integer(data['sequence'], Number.MAX_SAFE_INTEGER);
  if (
    !sequence ||
    (version !== 1 && version !== 2 && version !== 3) ||
    typeof authorized !== 'boolean' ||
    (version !== 3 && !authorized)
  )
    throw new AccountError(400, 'Invalid protected group session summary.');
  return {
    id: fingerprint(data['id']),
    sequence,
    mlsId: encodedBytes(data['mlsId'], 16, true),
    version,
    hasAuthorizedMembers: authorized,
  };
}
