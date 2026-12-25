import { AccountError, keys, object, uuid } from '../account/index.ts';
import { canonical, digest, fingerprint } from '../devices/index.ts';
import { archiveDeviceId } from './archive-access.ts';
import type { ArchiveDevice } from './archive-access.ts';
import { encodedBytes, pilotPublicKeyBytes } from './index.ts';

export const conversationDevices = 64;
export const conversationWelcomeBytes = 768 * 1024;
export const conversationMessageBytes = 48 * 1024;

export interface LiveMember extends ArchiveDevice {
  signingKey: string;
  /** A sender is already part of the group and contributes no KeyPackage. */
  packageHash: string | null;
}

export interface LiveRoster {
  members: LiveMember[];
  hash: string;
}

export interface LivePacket {
  welcome: string | null;
  message: string;
}

export interface LiveOpeningReference {
  id: string;
  hash: string;
}

export function liveRosterMember(
  roster: LiveRoster,
  device: ArchiveDevice,
): LiveMember | undefined {
  return roster.members.find(
    ({ accountId, deviceId }) =>
      accountId === device.accountId && deviceId === device.deviceId,
  );
}

export function liveOpeningReference(input: unknown): LiveOpeningReference {
  const data = object(input);
  keys(data, ['id', 'hash']);
  return { id: uuid(data['id']), hash: fingerprint(data['hash']) };
}

function liveMember(input: unknown): LiveMember {
  const data = object(input);
  keys(data, ['accountId', 'deviceId', 'signingKey', 'packageHash']);
  return {
    accountId: uuid(data['accountId']),
    deviceId: uuid(data['deviceId']),
    signingKey: encodedBytes(data['signingKey'], pilotPublicKeyBytes, true),
    packageHash:
      data['packageHash'] === null ? null : fingerprint(data['packageHash']),
  };
}

export function liveRoster(input: unknown): LiveRoster {
  const data = object(input);
  keys(data, ['members', 'hash']);
  const raw: unknown = data['members'];
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > conversationDevices)
    throw new AccountError(400, 'Invalid experimental MLS roster.');
  const members = raw.map(liveMember);
  if (new Set(members.map(archiveDeviceId)).size !== members.length)
    throw new AccountError(400, 'Duplicate experimental MLS roster device.');
  return { members, hash: fingerprint(data['hash']) };
}

export function livePacket(input: unknown, opening: boolean): LivePacket {
  const data = object(input);
  keys(data, ['welcome', 'message']);
  if (!opening && data['welcome'] !== null)
    throw new AccountError(400, 'Unexpected experimental follow-up Welcome.');
  return {
    welcome: opening
      ? encodedBytes(data['welcome'], conversationWelcomeBytes)
      : null,
    message: encodedBytes(data['message'], conversationMessageBytes),
  };
}

export function livePacketHash(packet: LivePacket): Promise<string> {
  return digest(canonical(packet));
}
