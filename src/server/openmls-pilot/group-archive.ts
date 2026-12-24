import {
  AccountError,
  base64,
  keys,
  uuid,
} from '../../shared/account/index.ts';
import type { AccountSession } from '../../shared/account/index.ts';
import { fingerprint } from '../../shared/devices/index.ts';
import {
  groupArchivePage,
  groupArchiveProof,
  groupArchiveStatement,
} from '../../shared/openmls-pilot/group-archive.ts';
import {
  pilotPublicKeyBytes,
  pilotSignatureBytes,
} from '../../shared/openmls-pilot/index.ts';
import type { PilotSignatureVerifier } from '../../shared/openmls-pilot/device-binding.ts';
import type { GroupStore, GroupMessageStore } from '../database/index.ts';
import { reserveOperationMemory } from '../memory-admission/index.ts';
import { createGroupArchiveMaterial } from './group-archive-material.ts';
import { GroupArchiveStore } from './group-archive-store.ts';
import { GroupHistoryStore } from './group-history-store.ts';
import {
  createGroupHistoryOperations,
  isGroupHistoryOperation,
} from './group-history.ts';
import type { Pool } from 'pg';
import type { PilotStore } from './store.ts';
import type { GroupStageStore } from './group-stage-store.ts';

type Dependencies = {
  pool: Pick<Pool, 'query'>;
  stages: Pick<GroupStageStore, 'requireLive'>;
  index?: Pick<GroupMessageStore, 'admitProtectedIndex'>;
  groups: Pick<
    GroupStore,
    'withGroupAuthority' | 'writable' | 'assertGroupControlCapacity'
  >;
  roster: Pick<PilotStore, 'deviceKey'>;
  verify: PilotSignatureVerifier;
};

export function isGroupArchiveOperation(value: unknown): boolean {
  return typeof value === 'string' && value.startsWith('group-pilot-archive-');
}

async function reserveArchive(
  { roster, verify }: Dependencies,
  store: GroupArchiveStore,
  session: AccountSession,
  data: Record<string, unknown>,
) {
  keys(data, ['operation', 'directory', 'proof']);
  const authority = { session, directory: fingerprint(data['directory']) };
  const proof = groupArchiveProof(data['proof']);
  const scope = proof.manifest.scope;
  if (
    session.accountId !== scope.publisher ||
    session.deviceId !== scope.device
  )
    throw new AccountError(403, 'Protected group archive publisher differs.');
  const key = base64(await roster.deviceKey(session), pilotPublicKeyBytes);
  if (
    !verify(
      key,
      groupArchiveStatement(proof.manifest),
      base64(proof.signature, pilotSignatureBytes),
    )
  )
    throw new AccountError(403, 'Protected group archive signature rejected.');
  return store.reserve(authority, proof);
}

function archiveAction(
  store: GroupArchiveStore,
  session: AccountSession,
  data: Record<string, unknown>,
) {
  const authority = { session, directory: fingerprint(data['directory']) };
  const group = {
    groupId: uuid(data['groupId']),
    head: fingerprint(data['head']),
  };
  const base = ['operation', 'directory', 'groupId', 'head'];
  if (data['operation'] === 'group-pilot-archive-current') {
    keys(data, [...base, 'cut']);
    return store.current(authority, {
      ...group,
      cut: fingerprint(data['cut']),
    });
  }
  const scope = { ...group, id: uuid(data['id']) };
  const fields = [...base, 'id'];
  switch (data['operation']) {
    case 'group-pilot-archive-page':
      keys(data, [...fields, 'page']);
      return store.write(authority, scope, groupArchivePage(data['page']));
    case 'group-pilot-archive-confirm':
      keys(data, fields);
      return store.confirm(authority, scope);
    case 'group-pilot-archive-cancel':
      keys(data, fields);
      return store.cancel(authority, scope);
    case 'group-pilot-archive-read':
      keys(data, [...fields, 'deviceId']);
      return store.read(
        authority,
        scope,
        data['deviceId'] === null ? null : uuid(data['deviceId']),
      );
    default:
      throw new AccountError(
        404,
        'Protected group archive operation unavailable.',
      );
  }
}

export function createGroupArchiveOperations(deps: Dependencies) {
  const store = new GroupArchiveStore(deps.groups);
  const material = createGroupArchiveMaterial(deps.groups);
  const history = createGroupHistoryOperations({
    ...deps,
    store: new GroupHistoryStore({
      pool: deps.pool,
      groups: deps.groups,
      archive: store,
      stages: deps.stages,
      ...(deps.index ? { index: deps.index } : {}),
    }),
  });
  return async (session: AccountSession, data: Record<string, unknown>) => {
    const release = reserveOperationMemory(
      (data['operation'] === 'group-pilot-archive-confirm' ? 32 : 4) *
        1024 *
        1024,
    );
    if (!release) throw new AccountError(429, 'Transfers busy. Resume later.');
    try {
      if (isGroupHistoryOperation(data['operation']))
        return await history(session, data);
      if (data['operation'] === 'group-pilot-archive-material')
        return await material(session, data);
      if (data['operation'] === 'group-pilot-archive-reserve')
        return await reserveArchive(deps, store, session, data);
      return await archiveAction(store, session, data);
    } finally {
      release();
    }
  };
}
