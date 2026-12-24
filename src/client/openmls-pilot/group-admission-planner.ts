import { eventHash, digest } from '../../shared/devices/index.ts';
import type { DirectoryEvent } from '../../shared/devices/index.ts';
import { groupEventHash } from '../../shared/groups/index.ts';
import { archiveDeviceId } from '../../shared/openmls-pilot/archive-access.ts';
import { groupMlsChangeLimit } from '../../shared/openmls-pilot/group-membership.ts';
import type { GroupMlsAddition } from '../../shared/openmls-pilot/group-membership.ts';
import type {
  GroupDeviceCursor,
  GroupDirectory,
  GroupMlsSessionSummary,
} from '../../shared/openmls-pilot/group-material.ts';
import type { PilotDeviceBinding } from '../../shared/openmls-pilot/device-binding.ts';
import { verifyGroupMaterial } from './group-material.ts';
import type { GroupSessionMember } from './group-session-checkpoint.ts';
import type { GroupSessionSyncInput } from './group-session-sync.ts';

export interface PreparedGroupAddition {
  member: GroupSessionMember;
  addition: GroupMlsAddition;
  record: PilotDeviceBinding;
}

export interface GroupAdmissionPlan {
  cut: string;
  session: GroupMlsSessionSummary | null;
  additions: PreparedGroupAddition[];
  removals: GroupSessionMember[];
  more: boolean;
}

interface MaterialReader {
  input: GroupSessionSyncInput;
  head: string;
  directory(accountId: string): Promise<DirectoryEvent>;
}

function materialReader(
  input: GroupSessionSyncInput,
  head: string,
): MaterialReader {
  const directories = new Map<string, Promise<DirectoryEvent>>();
  return {
    input,
    head,
    directory(accountId) {
      let read = directories.get(accountId);
      if (!read) {
        read = input.history(accountId).then((events) => {
          const event = events.at(-1);
          if (!event || event.accountId !== accountId)
            throw new Error('Protected group directory unavailable.');
          return event;
        });
        directories.set(accountId, read);
      }
      return read;
    },
  };
}

async function materialPage(
  reader: MaterialReader,
  cut: string | null,
  after: GroupDeviceCursor | null,
) {
  const { input, head } = reader;
  return verifyGroupMaterial(
    await input.request('group-pilot-material', {
      groupId: input.group.groupId,
      head,
      cut,
      after,
      excludeAdmitted: true,
    }),
    {
      group: input.group,
      cut,
      after,
      directory: (accountId) => reader.directory(accountId),
      verify: input.runtime.verify_identity_signature,
    },
  );
}

async function authorizedDevices(
  reader: MaterialReader,
  directories: readonly GroupDirectory[],
) {
  const active = new Set<string>();
  for (const { accountId, head } of directories) {
    const event = await reader.directory(accountId);
    if ((await eventHash(event)) !== head)
      throw new Error('Protected group directory changed.');
    for (const { id } of event.devices)
      active.add(archiveDeviceId({ accountId, deviceId: id }));
  }
  return active;
}

async function addition(
  record: PilotDeviceBinding,
  hash: string,
): Promise<PreparedGroupAddition> {
  const { accountId, deviceId, signingKey } = record.body;
  const member = {
    accountId,
    deviceId,
    signingKey,
    keyHash: await digest(signingKey),
  };
  return {
    member,
    addition: {
      accountId,
      deviceId,
      keyHash: member.keyHash,
      packageHash: hash,
    },
    record,
  };
}

async function readAdditions(
  reader: MaterialReader,
  initial: Awaited<ReturnType<typeof materialPage>>,
  excluded: ReadonlySet<string>,
) {
  const additions: PreparedGroupAddition[] = [];
  const seen = new Set<string>();
  let page = initial;
  for (;;) {
    for (const { record, hash } of page.packages) {
      const id = archiveDeviceId(record.body);
      if (excluded.has(id)) continue;
      if (seen.has(id))
        throw new Error('Repeated protected group device offer.');
      seen.add(id);
      additions.push(await addition(record, hash));
      if (additions.length > groupMlsChangeLimit)
        return {
          additions: additions.slice(0, groupMlsChangeLimit),
          more: true,
        };
    }
    if (!page.next) return { additions, more: false };
    page = await materialPage(reader, initial.cut, page.next);
  }
}

/** Remove obsolete devices before introducing new members into the current MLS session. */
export async function planGroupAdmission(
  input: GroupSessionSyncInput,
  current: readonly GroupSessionMember[],
): Promise<GroupAdmissionPlan> {
  const reader = materialReader(input, await groupEventHash(input.group));
  const first = await materialPage(reader, null, null);
  if (first.session === undefined)
    throw new Error('Protected group session summary is missing.');
  if (!current.length && first.session?.hasAuthorizedMembers)
    return {
      cut: first.cut,
      session: first.session,
      additions: [],
      removals: [],
      more: false,
    };

  const authorized = await authorizedDevices(reader, first.directories);
  const removals = current.filter(
    (member) => !authorized.has(archiveDeviceId(member)),
  );
  if (removals.length)
    return {
      cut: first.cut,
      session: first.session,
      additions: [],
      removals: removals.slice(0, groupMlsChangeLimit),
      more: true,
    };
  const excluded = new Set([...current, input.local].map(archiveDeviceId));
  const next = await readAdditions(reader, first, excluded);
  return { cut: first.cut, session: first.session, removals: [], ...next };
}
