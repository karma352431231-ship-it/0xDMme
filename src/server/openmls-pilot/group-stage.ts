import {
  AccountError,
  base64,
  keys,
  uuid,
} from '../../shared/account/index.ts';
import type { AccountSession } from '../../shared/account/index.ts';
import { partLimit } from '../../shared/attachments/index.ts';
import { fingerprint } from '../../shared/devices/index.ts';
import { pilotPublicKeyBytes } from '../../shared/openmls-pilot/index.ts';
import type { PilotSignatureVerifier } from '../../shared/openmls-pilot/device-binding.ts';
import {
  groupStageId,
  groupStageProof,
  groupStageSignature,
  groupStageStatement,
  stageObjectName,
  stagePartLimit,
} from '../../shared/openmls-pilot/group-stage.ts';
import { integer } from '../../shared/vault/index.ts';
import { groupDeviceCursor } from '../../shared/openmls-pilot/group-material.ts';
import { reserveOperationMemory } from '../memory-admission/index.ts';
import type { GroupStageStore } from './group-stage-store.ts';
import type { PilotStore } from './store.ts';

interface StageOperations {
  stages: GroupStageStore;
  roster: Pick<PilotStore, 'deviceKey'>;
  verify: PilotSignatureVerifier;
}

const prefix = 'group-pilot-stage-';
export function isGroupStageOperation(value: unknown): boolean {
  return typeof value === 'string' && value.startsWith(prefix);
}

async function reserve(
  { stages, roster, verify }: StageOperations,
  session: AccountSession,
  data: Record<string, unknown>,
) {
  keys(data, ['operation', 'directory', 'proof']);
  const authority = { session, directory: fingerprint(data['directory']) };
  const proof = groupStageProof(data['proof']);
  const manifest = proof.manifest;
  if (
    manifest.publisher !== session.accountId ||
    manifest.device !== session.deviceId
  )
    throw new AccountError(
      403,
      'Group stage does not belong to the authorized device.',
    );
  const id = await groupStageId(manifest);
  const key = base64(await roster.deviceKey(session), pilotPublicKeyBytes);
  if (!verify(key, groupStageStatement(id), groupStageSignature(proof)))
    throw new AccountError(
      403,
      'Experimental group stage signature was rejected.',
    );
  return stages.reserve(authority, { id, proof });
}

function part(data: Record<string, unknown>) {
  return {
    name: stageObjectName(data['name']),
    index: integer(data['index'], stagePartLimit - 1),
  };
}

function treeAction(
  stages: GroupStageStore,
  authority: {
    session: AccountSession;
    directory: string;
  },
  scope: { groupId: string; head: string; id: string },
  data: Record<string, unknown>,
) {
  const input = { ...scope, hash: fingerprint(data['hash']) };
  const fields = ['operation', 'directory', 'groupId', 'head', 'id', 'hash'];
  if (data['operation'] === 'group-pilot-stage-tree-put') {
    keys(data, [...fields, 'payload']);
    return stages.writeTreeBlock(
      authority,
      input,
      base64(data['payload'], partLimit),
    );
  }
  keys(data, fields);
  return stages.readTreeBlock(authority, input);
}

function stageAction(
  stages: GroupStageStore,
  session: AccountSession,
  data: Record<string, unknown>,
) {
  const authority = { session, directory: fingerprint(data['directory']) };
  const group = {
    groupId: uuid(data['groupId']),
    head: fingerprint(data['head']),
  };
  const base = ['operation', 'directory', 'groupId', 'head'];
  if (data['operation'] === 'group-pilot-stage-list') {
    keys(data, [
      ...base,
      'after',
      ...(Object.hasOwn(data, 'anchor') ? ['anchor'] : []),
    ]);
    return stages.list(
      authority,
      group,
      integer(data['after'], Number.MAX_SAFE_INTEGER),
      data['anchor'] === undefined || data['anchor'] === null
        ? data['anchor']
        : fingerprint(data['anchor']),
    );
  }
  const scope = { ...group, id: fingerprint(data['id']) };
  if (data['operation'] === 'group-pilot-stage-roster') {
    keys(data, [...base, 'id', 'after']);
    return stages.roster(authority, scope, groupDeviceCursor(data['after']));
  }
  if (
    data['operation'] === 'group-pilot-stage-tree-put' ||
    data['operation'] === 'group-pilot-stage-tree-read'
  )
    return treeAction(stages, authority, scope, data);
  return stageObjectAction(stages, authority, scope, data);
}

function stageObjectAction(
  stages: GroupStageStore,
  authority: { session: AccountSession; directory: string },
  scope: { groupId: string; head: string; id: string },
  data: Record<string, unknown>,
) {
  const fields = ['operation', 'directory', 'groupId', 'head', 'id'];
  switch (data['operation']) {
    case 'group-pilot-stage-put':
      keys(data, [...fields, 'name', 'index', 'payload']);
      return stages.write(
        authority,
        { ...scope, ...part(data) },
        base64(data['payload'], partLimit),
      );
    case 'group-pilot-stage-confirm':
      keys(data, fields);
      return stages.confirm(authority, scope);
    case 'group-pilot-stage-authority':
      keys(data, fields);
      return stages.publisher(authority, scope);
    case 'group-pilot-stage-manifest':
      keys(data, fields);
      return stages.manifest(authority, scope);
    case 'group-pilot-stage-read':
      keys(data, [...fields, 'name', 'index']);
      return stages.read(authority, { ...scope, ...part(data) });
    case 'group-pilot-stage-cancel':
      keys(data, fields);
      return stages.cancel(authority, scope);
    default:
      throw new AccountError(404, 'Experimental stage operation unavailable.');
  }
}

export function createGroupStageOperations(deps: StageOperations) {
  return async (session: AccountSession, data: Record<string, unknown>) => {
    const release = reserveOperationMemory(partLimit * 8);
    if (!release) throw new AccountError(429, 'Transfers busy. Resume later.');
    try {
      return await (data['operation'] === 'group-pilot-stage-reserve'
        ? reserve(deps, session, data)
        : stageAction(deps.stages, session, data));
    } finally {
      release();
    }
  };
}
