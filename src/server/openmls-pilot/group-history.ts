import {
  AccountError,
  base64,
  keys,
  uuid,
} from '../../shared/account/index.ts';
import type { AccountSession } from '../../shared/account/index.ts';
import { partLimit } from '../../shared/attachments/index.ts';
import { fingerprint } from '../../shared/devices/index.ts';
import {
  groupArchiveMessageBytes,
  groupHistoryCopyProof,
  groupHistoryCopyStatement,
} from '../../shared/openmls-pilot/group-archive-message.ts';
import {
  pilotPublicKeyBytes,
  pilotSignatureBytes,
} from '../../shared/openmls-pilot/index.ts';
import type { PilotSignatureVerifier } from '../../shared/openmls-pilot/device-binding.ts';
import { integer } from '../../shared/vault/index.ts';
import type { PilotStore } from './store.ts';
import type { GroupHistoryStore } from './group-history-store.ts';

type Dependencies = {
  store: GroupHistoryStore;
  roster: Pick<PilotStore, 'deviceKey'>;
  verify: PilotSignatureVerifier;
};
const prefix = 'group-pilot-archive-history-';

export function isGroupHistoryOperation(value: unknown): boolean {
  return typeof value === 'string' && value.startsWith(prefix);
}

async function reserveHistory(
  { store, roster, verify }: Dependencies,
  session: AccountSession,
  data: Record<string, unknown>,
) {
  keys(data, ['operation', 'directory', 'groupId', 'head', 'proof']);
  const authority = { session, directory: fingerprint(data['directory']) };
  const proof = groupHistoryCopyProof(data['proof']);
  const scope = proof.manifest.scope;
  const groupId = uuid(data['groupId']);
  if (
    scope.groupId !== groupId ||
    scope.sender !== session.accountId ||
    scope.device !== session.deviceId
  )
    throw new AccountError(403, 'Protected group history sender differs.');
  const key = base64(await roster.deviceKey(session), pilotPublicKeyBytes);
  if (
    !verify(
      key,
      groupHistoryCopyStatement(proof.manifest),
      base64(proof.signature, pilotSignatureBytes),
    )
  )
    throw new AccountError(403, 'Protected group history signature rejected.');
  return store.reserve(
    authority,
    { groupId, head: fingerprint(data['head']), id: scope.id },
    proof,
  );
}

function historyAction(
  store: GroupHistoryStore,
  session: AccountSession,
  data: Record<string, unknown>,
) {
  const authority = { session, directory: fingerprint(data['directory']) };
  const group = {
    groupId: uuid(data['groupId']),
    head: fingerprint(data['head']),
  };
  const base = ['operation', 'directory', 'groupId', 'head'];
  if (data['operation'] === 'group-pilot-archive-history-list') {
    keys(data, [...base, 'before']);
    return store.list(
      authority,
      group,
      data['before'] === null
        ? null
        : integer(data['before'], Number.MAX_SAFE_INTEGER),
    );
  }
  const scope = { ...group, id: uuid(data['id']) };
  const fields = [...base, 'id'];
  const position = () => ({
    ...scope,
    position: integer(
      data['position'],
      Math.ceil(groupArchiveMessageBytes / partLimit) - 1,
    ),
  });
  switch (data['operation']) {
    case 'group-pilot-archive-history-put':
      keys(data, [...fields, 'position', 'payload']);
      return store.put(
        authority,
        position(),
        base64(data['payload'], partLimit),
      );
    case 'group-pilot-archive-history-confirm':
      keys(data, fields);
      return store.confirm(authority, scope);
    case 'group-pilot-archive-history-cancel':
      keys(data, fields);
      return store.cancel(authority, scope);
    case 'group-pilot-archive-history-authority':
      keys(data, fields);
      return store.publisher(authority, scope);
    case 'group-pilot-archive-history-manifest':
      keys(data, fields);
      return store.manifest(authority, scope);
    case 'group-pilot-archive-history-read':
      keys(data, [...fields, 'position']);
      return store.read(authority, position());
    default:
      throw new AccountError(
        404,
        'Protected group history operation unavailable.',
      );
  }
}

export function createGroupHistoryOperations(deps: Dependencies) {
  return (session: AccountSession, data: Record<string, unknown>) =>
    data['operation'] === 'group-pilot-archive-history-reserve'
      ? reserveHistory(deps, session, data)
      : historyAction(deps.store, session, data);
}
