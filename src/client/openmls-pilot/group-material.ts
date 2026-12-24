import { AccountError, keys, object } from '../../shared/account/index.ts';
import { digest, fingerprint } from '../../shared/devices/index.ts';
import type { DirectoryEvent } from '../../shared/devices/index.ts';
import {
  groupEventHash,
  groupParticipantLimit,
} from '../../shared/groups/index.ts';
import type { GroupEvent } from '../../shared/groups/index.ts';
import { archiveDeviceId } from '../../shared/openmls-pilot/archive-access.ts';
import {
  pilotDeviceBinding,
  verifyPilotDeviceBinding,
} from '../../shared/openmls-pilot/device-binding.ts';
import type { PilotSignatureVerifier } from '../../shared/openmls-pilot/device-binding.ts';
import {
  groupAudienceCut,
  groupDeviceCursor,
  groupMlsSessionSummary,
  groupPilotDirectory,
  groupPilotMaterialPageSize,
} from '../../shared/openmls-pilot/group-material.ts';
import type { GroupDeviceCursor } from '../../shared/openmls-pilot/group-material.ts';

interface GroupMaterialAuthority {
  group: GroupEvent;
  cut: string | null;
  after: GroupDeviceCursor | null;
  directory(accountId: string): Promise<DirectoryEvent>;
  verify: PilotSignatureVerifier;
}

const invalid = () =>
  new AccountError(
    409,
    'Experimental group device material differs from its authority.',
  );

function boundedItems(value: unknown, limit: number): unknown[] {
  if (!Array.isArray(value) || value.length > limit) throw invalid();
  return value;
}

/** Verifies a bounded page against the signed membership and device histories. */
export async function verifyGroupMaterial(
  raw: unknown,
  authority: GroupMaterialAuthority,
) {
  const data = object(raw);
  const session = Object.hasOwn(data, 'session')
    ? groupMlsSessionSummary(data['session'])
    : undefined;
  keys(data, [
    'cut',
    'directories',
    'packages',
    'next',
    ...(session !== undefined ? ['session'] : []),
  ]);
  const directories = boundedItems(
    data['directories'],
    groupParticipantLimit,
  ).map(groupPilotDirectory);
  const group = authority.group;
  const scope = { groupId: group.groupId, head: await groupEventHash(group) };
  const cut = await groupAudienceCut(scope, group, directories);
  if (
    cut !== fingerprint(data['cut']) ||
    (authority.cut !== null && cut !== authority.cut)
  )
    throw invalid();
  const heads = new Map(
    directories.map(({ accountId, head }) => [accountId, head]),
  );
  const next = groupDeviceCursor(data['next']);
  if (
    next &&
    (!heads.has(next.accountId) ||
      (authority.after &&
        archiveDeviceId(next) <= archiveDeviceId(authority.after)))
  )
    throw invalid();
  const packages = await verifyPackages(
    boundedItems(data['packages'], groupPilotMaterialPageSize),
    authority,
    heads,
  );
  return { cut, directories, packages, next, session };
}

async function verifyPackages(
  entries: readonly unknown[],
  authority: GroupMaterialAuthority,
  heads: ReadonlyMap<string, string>,
) {
  const seen = new Set<string>();
  const verified = new Map<string, Promise<DirectoryEvent>>();
  return Promise.all(
    entries.map(async (raw) => {
      const row = object(raw);
      keys(row, ['record', 'hash']);
      const record = pilotDeviceBinding(row['record']);
      const body = record.body;
      const id = archiveDeviceId(body);
      const hash = await digest(body.keyPackage);
      if (
        heads.get(body.accountId) !== body.directory ||
        seen.has(id) ||
        row['hash'] !== hash
      )
        throw invalid();
      seen.add(id);
      let directory = verified.get(body.accountId);
      if (!directory) {
        directory = authority.directory(body.accountId);
        verified.set(body.accountId, directory);
      }
      await verifyPilotDeviceBinding(record, await directory, authority.verify);
      return { record, hash };
    }),
  );
}
