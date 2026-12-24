import { AccountError, keys, object, uuid } from '../account/index.ts';
import {
  canonical,
  deviceLimit,
  digest,
  fingerprint,
} from '../devices/index.ts';
import { groupParticipantLimit } from '../groups/index.ts';
import { archiveDeviceId } from './archive-access.ts';
import type { ArchiveDevice } from './archive-access.ts';

export const groupMlsChangeLimit = 256;
export const groupMlsMemberLimit = groupParticipantLimit * deviceLimit;

export interface GroupMlsMember extends ArchiveDevice {
  keyHash: string;
}
export interface GroupMlsAddition extends GroupMlsMember {
  packageHash: string;
}
export interface GroupMlsChange {
  host: GroupMlsMember | null;
  additions: GroupMlsAddition[];
  removals: GroupMlsMember[];
  rosterHash: string;
}

function invalid() {
  return new AccountError(400, 'Invalid signed group membership change.');
}

export function groupMlsMember(raw: unknown): GroupMlsMember {
  const data = object(raw);
  keys(data, ['accountId', 'deviceId', 'keyHash']);
  return {
    accountId: uuid(data['accountId']),
    deviceId: uuid(data['deviceId']),
    keyHash: fingerprint(data['keyHash']),
  };
}

function groupMlsAddition(raw: unknown): GroupMlsAddition {
  const data = object(raw);
  keys(data, ['accountId', 'deviceId', 'keyHash', 'packageHash']);
  return {
    ...groupMlsMember({
      accountId: data['accountId'],
      deviceId: data['deviceId'],
      keyHash: data['keyHash'],
    }),
    packageHash: fingerprint(data['packageHash']),
  };
}

function ordered<T extends GroupMlsMember>(
  raw: unknown,
  parse: (value: unknown) => T,
): T[] {
  if (!Array.isArray(raw) || raw.length > groupMlsChangeLimit) throw invalid();
  const members = raw.map(parse);
  if (
    members.some(
      (member, index) =>
        index > 0 &&
        archiveDeviceId(member) <= archiveDeviceId(members[index - 1]!),
    )
  )
    throw invalid();
  return members;
}

export function groupMlsChange(value: unknown): GroupMlsChange {
  const data = object(value);
  keys(data, ['host', 'additions', 'removals', 'rosterHash']);
  const host = data['host'] === null ? null : groupMlsMember(data['host']);
  const additions = ordered(data['additions'], groupMlsAddition);
  const removals = ordered(data['removals'], groupMlsMember);
  const identities = [...(host ? [host] : []), ...additions, ...removals].map(
    archiveDeviceId,
  );
  if (
    new Set(identities).size !== identities.length ||
    Boolean(host && removals.length) ||
    new Set(additions.map(({ packageHash }) => packageHash)).size !==
      additions.length
  )
    throw invalid();
  return {
    host,
    additions,
    removals,
    rosterHash: fingerprint(data['rosterHash']),
  };
}

export function groupMlsRosterHash(
  members: readonly GroupMlsMember[],
): Promise<string> {
  const sorted = members
    .map(({ accountId, deviceId, keyHash }) => ({
      accountId,
      deviceId,
      keyHash,
    }))
    .sort((first, second) =>
      archiveDeviceId(first) < archiveDeviceId(second) ? -1 : 1,
    );
  if (
    !sorted.length ||
    sorted.length > groupMlsMemberLimit ||
    new Set(sorted.map(({ deviceId }) => deviceId)).size !== sorted.length
  )
    throw invalid();
  return digest(canonical(['0xDMme group MLS roster v1', sorted]));
}
