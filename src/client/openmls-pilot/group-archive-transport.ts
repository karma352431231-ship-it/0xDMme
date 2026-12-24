import {
  AccountError,
  keys,
  object,
  uuid,
} from '../../shared/account/index.ts';
import { eventHash, fingerprint } from '../../shared/devices/index.ts';
import type { DirectoryEvent } from '../../shared/devices/index.ts';
import {
  groupEventHash,
  groupParticipantLimit,
} from '../../shared/groups/index.ts';
import type { GroupEvent } from '../../shared/groups/index.ts';
import { groupArchiveMaterialPageSize } from '../../shared/openmls-pilot/group-archive.ts';
import type {
  GroupArchivePage,
  GroupArchiveProof,
} from '../../shared/openmls-pilot/group-archive.ts';
import {
  groupAudienceCut,
  groupPilotDirectory,
} from '../../shared/openmls-pilot/group-material.ts';
import { integer } from '../../shared/vault/index.ts';
import type { ArchiveParticipant } from './archive-authority.ts';
import type { OpenMlsBindings } from './bindings.ts';
import { verifyAccountArchiveKey } from './conversation-authority.ts';

export type GroupArchivePort = (
  operation: string,
  payload: Record<string, unknown>,
) => Promise<unknown>;
const unavailable = () =>
  new AccountError(409, 'Protected group archive material changed.');

interface MaterialInput {
  runtime: OpenMlsBindings;
  request: GroupArchivePort;
  group: GroupEvent;
  history(accountId: string): Promise<readonly DirectoryEvent[]>;
}

function checkedMaterial(raw: unknown) {
  const data = object(raw);
  keys(data, ['cut', 'directories', 'accounts', 'next']);
  if (
    !Array.isArray(data['directories']) ||
    data['directories'].length > groupParticipantLimit ||
    !Array.isArray(data['accounts']) ||
    data['accounts'].length > groupArchiveMaterialPageSize
  )
    throw unavailable();
  return {
    directories: data['directories'].map(groupPilotDirectory),
    accounts: data['accounts'] as unknown[],
    cut: fingerprint(data['cut']),
    next: data['next'],
  };
}

async function materialPage(
  input: MaterialInput,
  request: { cut: string | null; after: string | null },
) {
  const { group, runtime } = input;
  const scope = { groupId: group.groupId, head: await groupEventHash(group) };
  const data = checkedMaterial(
    await input.request('group-pilot-archive-material', {
      ...scope,
      ...request,
    }),
  );
  const { directories } = data;
  const cut = await groupAudienceCut(scope, group, directories);
  if (cut !== data.cut || (request.cut !== null && request.cut !== cut))
    throw unavailable();
  const remaining = directories.filter(
    ({ accountId }) => request.after === null || accountId > request.after,
  );
  const expected = remaining.slice(0, groupArchiveMaterialPageSize);
  if (expected.length !== data.accounts.length) throw unavailable();
  const participants = await Promise.all(
    data.accounts.map(async (raw, index) => {
      const row = object(raw);
      keys(row, ['accountId', 'recovery', 'accesses']);
      const accountId = uuid(row['accountId']);
      if (expected[index]?.accountId !== accountId) throw unavailable();
      const history = await input.history(accountId);
      const directory = history.at(-1);
      if (
        !directory ||
        directory.accountId !== accountId ||
        (await eventHash(directory)) !== expected[index].head
      )
        throw unavailable();
      return {
        directory,
        accesses: row['accesses'],
        archiveKey: await verifyAccountArchiveKey({
          runtime,
          history,
          proof: row['recovery'],
        }),
      };
    }),
  );
  const next =
    remaining.length > groupArchiveMaterialPageSize
      ? expected.at(-1)!.accountId
      : null;
  if (data.next !== next) throw unavailable();
  return { participants, next, cut };
}

/** Account/device history is supplied by the existing verified group authority. */
export async function readGroupArchiveParticipants(
  input: MaterialInput,
): Promise<{
  cut: string;
  participants: ArchiveParticipant[];
}> {
  const participants: ArchiveParticipant[] = [];
  let cut: string | null = null;
  let after: string | null = null;
  do {
    const page = await materialPage(input, { cut, after });
    participants.push(...page.participants);
    cut = page.cut;
    after = page.next;
  } while (after !== null);
  return { cut, participants };
}

export async function uploadGroupArchive(
  port: GroupArchivePort,
  prepared: { proof: GroupArchiveProof; pages: readonly GroupArchivePage[] },
): Promise<void> {
  const { proof } = prepared;
  const { groupId, head, id } = proof.manifest.scope;
  const scope = { groupId, head, id };
  const reserved = object(await port('group-pilot-archive-reserve', { proof }));
  if (
    reserved['id'] !== id ||
    typeof reserved['ready'] !== 'boolean' ||
    !Array.isArray(reserved['pages'])
  )
    throw unavailable();
  if (!reserved['ready'])
    await uploadArchivePages(port, { prepared, received: reserved['pages'] });
  const result = object(await port('group-pilot-archive-confirm', scope));
  if (result['id'] !== id || result['ready'] !== true) throw unavailable();
}

async function uploadArchivePages(
  port: GroupArchivePort,
  input: {
    prepared: { proof: GroupArchiveProof; pages: readonly GroupArchivePage[] };
    received: unknown[];
  },
) {
  const { proof, pages } = input.prepared;
  const { groupId, head, id } = proof.manifest.scope;
  const received = new Set(
    input.received.map((position) => integer(position, pages.length - 1)),
  );
  for (const page of pages) {
    if (received.has(page.position)) continue;
    const ack = object(
      await port('group-pilot-archive-page', { groupId, head, id, page }),
    );
    if (
      ack['position'] !== page.position ||
      ack['hash'] !== proof.manifest.pages[page.position]?.hash
    )
      throw unavailable();
  }
}
