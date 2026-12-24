import {
  AccountError,
  base64,
  keys,
  object,
} from '../../shared/account/index.ts';
import { digest } from '../../shared/devices/index.ts';
import {
  archiveAccess,
  archiveDeviceId,
} from '../../shared/openmls-pilot/archive-access.ts';
import type {
  ArchiveAccess,
  ArchiveDevice,
} from '../../shared/openmls-pilot/archive-access.ts';
import {
  pilotPublicKeyBytes,
  encodedBytes,
} from '../../shared/openmls-pilot/index.ts';
import {
  groupMlsChange,
  groupMlsMember,
  groupMlsMemberLimit,
  groupMlsRosterHash,
} from '../../shared/openmls-pilot/group-membership.ts';
import type {
  GroupMlsAddition,
  GroupMlsMember,
} from '../../shared/openmls-pilot/group-membership.ts';
import { groupDeviceCursor } from '../../shared/openmls-pilot/group-material.ts';
import type { GroupMlsScope } from '../../shared/openmls-pilot/group-material.ts';
import type { GroupStageManifest } from '../../shared/openmls-pilot/group-stage.ts';
import type { Bytes } from './bindings.ts';
import type { GroupStagePort } from './group-stage.ts';

const unavailable = () =>
  new AccountError(409, 'Signed group MLS roster differs.');

function sorted<T extends GroupMlsMember>(members: readonly T[]): T[] {
  return [...members].sort((first, second) =>
    archiveDeviceId(first) < archiveDeviceId(second) ? -1 : 1,
  );
}

/** Build the signed delta from the verified current roster and prepared directory material. */
export async function prepareGroupMembershipChange(input: {
  current: readonly GroupMlsMember[];
  host: GroupMlsMember | null;
  additions: readonly GroupMlsAddition[];
  removals: readonly GroupMlsMember[];
}) {
  const { current, host, additions, removals } = input;
  const removed = new Set(removals.map(archiveDeviceId));
  const next = [
    ...current.filter((member) => !removed.has(archiveDeviceId(member))),
    ...(host ? [host] : []),
    ...additions,
  ];
  return groupMlsChange({
    host,
    additions: sorted(additions),
    removals: sorted(removals),
    rosterHash: await groupMlsRosterHash(next),
  });
}

interface RosterMember extends GroupMlsMember {
  signingKey: Bytes;
  access: ArchiveAccess;
}

async function rosterMember(raw: unknown): Promise<RosterMember> {
  const data = object(raw);
  keys(data, ['accountId', 'deviceId', 'keyHash', 'signingKey', 'access']);
  const member = groupMlsMember({
    accountId: data['accountId'],
    deviceId: data['deviceId'],
    keyHash: data['keyHash'],
  });
  const signingKey = encodedBytes(
    data['signingKey'],
    pilotPublicKeyBytes,
    true,
  );
  const access = archiveAccess(data['access']);
  if (
    (await digest(signingKey)) !== member.keyHash ||
    archiveDeviceId(access.body) !== archiveDeviceId(member) ||
    access.body.signingKey !== signingKey
  )
    throw unavailable();
  return {
    ...member,
    signingKey: base64(signingKey, pilotPublicKeyBytes),
    access,
  };
}

async function readRosterPage(
  request: GroupStagePort,
  scope: GroupMlsScope & { id: string },
  after: ArchiveDevice | null,
) {
  const raw = object(
    await request('group-pilot-stage-roster', { ...scope, after }),
  );
  keys(raw, ['members', 'next']);
  if (!Array.isArray(raw['members']) || raw['members'].length > 64)
    throw unavailable();
  const members = await Promise.all(raw['members'].map(rosterMember));
  const last = members.at(-1);
  const next = groupDeviceCursor(raw['next']);
  if (
    (next && (!last || archiveDeviceId(last) !== archiveDeviceId(next))) ||
    (after &&
      (!members[0] || archiveDeviceId(members[0]) <= archiveDeviceId(after)))
  )
    throw unavailable();
  return { members, next };
}

/** The signed stage pins the complete roster; the caller verifies each device's
 * signing identity against the applicable account directory history. */
export async function readGroupMembershipRoster(input: {
  request: GroupStagePort;
  scope: GroupMlsScope & { id: string };
  manifest: Extract<GroupStageManifest, { version: 3 }>;
  verify: (
    member: GroupMlsMember,
    key: Bytes,
    access: ArchiveAccess,
  ) => Promise<void>;
}): Promise<RosterMember[]> {
  const { request, scope, manifest, verify } = input;
  if (manifest.groupId !== scope.groupId) throw unavailable();
  const members: RosterMember[] = [];
  let after: ArchiveDevice | null = null;
  do {
    const page = await readRosterPage(request, scope, after);
    if (members.length + page.members.length > groupMlsMemberLimit)
      throw unavailable();
    await Promise.all(
      page.members.map((member) =>
        verify(member, member.signingKey, member.access),
      ),
    );
    members.push(...page.members);
    after = page.next;
  } while (after !== null);
  if ((await groupMlsRosterHash(members)) !== manifest.change.rosterHash)
    throw unavailable();
  return members;
}
