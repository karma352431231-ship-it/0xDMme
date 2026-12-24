import { randomUUID } from 'node:crypto';
import { TextEncoder } from 'node:util';
import {
  AccountError,
  base64,
  encode,
  keys,
  object,
} from '../../src/shared/account/index.ts';
import {
  attachmentRef,
  partLimit,
} from '../../src/shared/attachments/index.ts';
import {
  canonical,
  deviceLimit,
  digest,
  fingerprint,
} from '../../src/shared/devices/index.ts';
import { groupParticipantLimit } from '../../src/shared/groups/index.ts';
import { pilotSignatureBytes } from '../../src/shared/openmls-pilot/index.ts';
import { bytesHash, integer } from '../../src/shared/vault/index.ts';

const maximumObjectBytes = 64 * 1024 * 1024;
const maximumStages = groupParticipantLimit * deviceLimit;
const encoder = new TextEncoder();

export function stageNumber(value) {
  const stage = integer(value, maximumStages);
  if (!stage) throw new AccountError(400, 'Invalid membership stage.');
  return stage;
}

export function stageObjectName(value) {
  if (value !== 'commit' && value !== 'welcome')
    throw new AccountError(400, 'Unknown stage object.');
  return value;
}

export function stagePart(bytes, index) {
  return bytes.subarray(index * partLimit, (index + 1) * partLimit);
}

async function describe(bytes) {
  if (!bytes.length || bytes.length > maximumObjectBytes)
    throw new AccountError(400, 'Invalid stage object length.');
  const parts = [];
  for (let offset = 0; offset < bytes.length; offset += partLimit) {
    const part = bytes.subarray(offset, offset + partLimit);
    parts.push({ bytes: part.length, hash: await bytesHash(part) });
  }
  return {
    id: randomUUID(),
    bytes: bytes.length,
    hash: await bytesHash(bytes),
    parts,
  };
}

function manifestValue(value) {
  const data = object(value);
  keys(data, ['version', 'group', 'stage', 'previous', 'commit', 'welcome']);
  if (data.version !== 1 || base64(data.group, 16).length !== 16)
    throw new AccountError(400, 'Invalid stage scope.');
  const commit = attachmentRef(data.commit, maximumObjectBytes);
  const welcome = attachmentRef(data.welcome, maximumObjectBytes);
  if (commit.id === welcome.id)
    throw new AccountError(400, 'Duplicate stage object.');
  return {
    version: 1,
    group: data.group,
    stage: stageNumber(data.stage),
    previous: data.previous === null ? null : fingerprint(data.previous),
    commit,
    welcome,
  };
}

async function stageStatement(manifest) {
  const id = await digest(canonical(manifest));
  return {
    id,
    statement: encoder.encode(canonical(['0xdmme-mls-stage-parts-v1', id])),
  };
}

export async function signStage({ scope, commit, welcome, sign }) {
  const manifest = manifestValue({
    version: 1,
    ...scope,
    commit: await describe(commit),
    welcome: await describe(welcome),
  });
  const { id, statement } = await stageStatement(manifest);
  const signature = encode(sign(statement));
  return { id, manifest, signature };
}

export async function verifyStage(raw, verify) {
  const data = object(raw);
  keys(data, ['id', 'manifest', 'signature']);
  const manifest = manifestValue(data.manifest);
  const { id, statement } = await stageStatement(manifest);
  const signature = base64(data.signature, pilotSignatureBytes);
  if (data.id !== id || !verify(statement, signature))
    throw new AccountError(400, 'Membership stage signature does not match.');
  return { id, manifest, signature: data.signature };
}
