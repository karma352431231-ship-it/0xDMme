import {
  protectedBackupAuthority,
  protectedBackupHeaderLimit,
} from '../../shared/openmls-pilot/backup.ts';
import type { ProtectedBackupAuthority } from '../../shared/openmls-pilot/backup.ts';
import type { BackupIdentity, BackupKeyProtection } from './protection.ts';
export type { BackupIdentity, BackupKeyProtection } from './protection.ts';
import { t } from '../../shared/i18n/index.ts';
import {
  base64,
  encode,
  keys,
  object,
  uuid,
} from '../../shared/account/index.ts';
import { canonical, fingerprint } from '../../shared/devices/index.ts';
import { bytesHash, integer } from '../../shared/vault/index.ts';
import {
  backupChunk,
  backupLimit,
  backupRecordLimit,
  backupRecordParts,
  backupItemLimit,
  backupFrameLimit,
  backupReportLimit,
} from '../../shared/backups/index.ts';
import type { BackupTarget } from '../../shared/backups/index.ts';
import type { VaultAuthority } from '../vault-authority/index.ts';
import { openBlock, sealBlock } from '../vault-crypto/index.ts';
import {
  backupRecord,
  serializeRecord,
  deserializeRecord,
  cleanupTarget,
  recordKey,
  groupSnapshotHash,
} from '../backup-records/index.ts';
import type { BackupRecord } from '../backup-records/index.ts';
import {
  attachmentContent,
  chatFileLimit,
  contentRefs,
} from '../../shared/attachments/index.ts';
import { BackupOutput } from './output.ts';
const encoder = new TextEncoder(),
  decoder = new TextDecoder('utf-8', { fatal: true });
const magic = encoder.encode('0xDMme01');
const protectedMagic = encoder.encode('0xDMme02');
type Header = BackupIdentity & {
  wrapped: { hash: string; bytes: number; ciphertext: string };
} & ({ version: 1 } | { version: 2; protection: ProtectedBackupAuthority });
type FrameBinding =
  { version: 1; header: Header } | { version: 2; hash: string };
async function frameBinding(h: Header): Promise<FrameBinding> {
  return h.version === 1
    ? { version: 1, header: h }
    : { version: 2, hash: await bytesHash(encoder.encode(canonical(h))) };
}

export interface RecordInfo {
  type: BackupRecord['type'];
  id: string;
  hash: string;
  start: number;
  parts: number;
  bytes: number;
  digest: string;
}
export interface BackupReport {
  version: 1;
  created: string;
  records: RecordInfo[];
  omitted: string[];
  root: string;
}
interface Frame {
  offset: number;
  length: number;
  kind: number;
}
function header(input: unknown): Header {
  const d = object(input);
  const version = d['version'];
  keys(d, [
    'version',
    'id',
    'accountId',
    'epoch',
    'wrapped',
    ...(version === 2 ? ['protection'] : []),
  ]);
  const w = object(d['wrapped']);
  keys(w, ['hash', 'bytes', 'ciphertext']);
  const epoch = integer(d['epoch'], 128),
    bytes = base64(w['ciphertext'], 256);
  if (
    (version !== 1 && version !== 2) ||
    !epoch ||
    bytes.length !== integer(w['bytes'], 256)
  )
    throw new Error('Unsupported backup format.');
  const identity = {
    id: uuid(d['id']),
    accountId: uuid(d['accountId']),
    epoch,
  };
  const wrapped = {
    hash: fingerprint(w['hash']),
    bytes: bytes.length,
    ciphertext: encode(bytes),
  };
  if (version === 2) {
    const protection = protectedBackupAuthority(d['protection']);
    if (protection.grants.accountId !== identity.accountId)
      throw new Error('Invalid protected backup authority.');
    return { version, ...identity, wrapped, protection };
  }
  return { version, ...identity, wrapped };
}
async function sealBackupHeader(
  a: VaultAuthority,
  identity: BackupIdentity,
  secret: Uint8Array<ArrayBuffer>,
  protection: BackupKeyProtection | undefined,
): Promise<Header> {
  const inner = await sealBlock(
    await a.key(identity.epoch),
    identity,
    encode(secret),
  );
  try {
    const outer = protection ? await protection.seal(a, identity, inner) : null;
    const bytes = outer?.bytes ?? inner;
    try {
      const wrapped = {
        hash: await bytesHash(bytes),
        bytes: bytes.length,
        ciphertext: encode(bytes),
      };
      return outer
        ? { version: 2, ...identity, wrapped, protection: outer.authority }
        : { version: 1, ...identity, wrapped };
    } finally {
      if (outer) outer.bytes.fill(0);
    }
  } finally {
    inner.fill(0);
  }
}
async function openBackupHeader(
  a: VaultAuthority,
  h: Header,
  protection: BackupKeyProtection | undefined,
): Promise<Uint8Array<ArrayBuffer>> {
  const outer = base64(h.wrapped.ciphertext, 256);
  if (
    outer.length !== h.wrapped.bytes ||
    (await bytesHash(outer)) !== h.wrapped.hash
  )
    throw new Error('Backup key wrapper differs.');
  let inner: Uint8Array<ArrayBuffer> | undefined;
  try {
    const identity = { id: h.id, accountId: h.accountId, epoch: h.epoch };
    if (h.version === 2) {
      if (!protection)
        throw new Error(
          'This backup requires the protected messaging recovery authority.',
        );
      inner = await protection.open(a, identity, h.protection, outer);
    } else inner = outer;
    return base64(
      await openBlock(
        await a.key(h.epoch),
        {
          ...identity,
          block: { hash: await bytesHash(inner), bytes: inner.length },
        },
        inner,
      ),
      32,
    );
  } finally {
    inner?.fill(0);
    outer.fill(0);
  }
}
function prefix(kind: number, length: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(5);
  bytes[0] = kind;
  new DataView(bytes.buffer).setUint32(1, length);
  return bytes;
}
function aad(
  binding: FrameBinding,
  index: number,
  kind: number,
): Uint8Array<ArrayBuffer> {
  return encoder.encode(
    canonical([
      '0xdmme-backup-frame',
      binding.version,
      binding.version === 1 ? binding.header : binding.hash,
      index,
      kind,
    ]),
  );
}
async function cipher(
  key: CryptoKey,
  context: { binding: FrameBinding; index: number; kind: number },
  bytes: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: aad(context.binding, context.index, context.kind),
        tagLength: 128,
      },
      key,
      Uint8Array.from(bytes),
    ),
  );
  const result = new Uint8Array(12 + encrypted.length);
  result.set(iv);
  result.set(encrypted, 12);
  return result;
}
async function decipher(
  key: CryptoKey,
  context: { binding: FrameBinding; index: number; kind: number },
  bytes: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  try {
    return new Uint8Array(
      await crypto.subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: Uint8Array.from(bytes.slice(0, 12)),
          additionalData: aad(context.binding, context.index, context.kind),
          tagLength: 128,
        },
        key,
        Uint8Array.from(bytes.slice(12)),
      ),
    );
  } catch (error: unknown) {
    // Authentication failure: the file was altered or damaged after export.
    if (error instanceof DOMException && error.name === 'OperationError')
      throw new Error(
        'Backup damaged or altered. Choose another intact copy.',
        {
          cause: error,
        },
      );
    throw error;
  }
}
async function chain(previous: string, bytes: Uint8Array): Promise<string> {
  const before = encoder.encode(previous);
  const joined = new Uint8Array(before.length + bytes.length);
  joined.set(before);
  joined.set(bytes, before.length);
  return bytesHash(joined);
}
export class BackupWriter {
  private readonly binding: FrameBinding;
  private readonly key: CryptoKey;
  private readonly output: BackupOutput;
  private readonly records: RecordInfo[] = [];
  private readonly ids = new Set<string>();
  private size = 0;
  private index = 0;
  private root = '';
  private finished = false;
  private constructor(
    binding: FrameBinding,
    key: CryptoKey,
    output: BackupOutput,
  ) {
    this.binding = binding;
    this.key = key;
    this.output = output;
  }
  static async create(
    a: VaultAuthority,
    protection?: BackupKeyProtection,
  ): Promise<BackupWriter> {
    const id = crypto.randomUUID(),
      raw = crypto.getRandomValues(new Uint8Array(32));
    try {
      const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, [
        'encrypt',
        'decrypt',
      ]);
      const identity = { id, accountId: a.session.accountId, epoch: a.epoch };
      const h = await sealBackupHeader(a, identity, raw, protection);
      const result = new BackupWriter(
        await frameBinding(h),
        key,
        await BackupOutput.create(),
      );
      const json = encoder.encode(canonical(h));
      const signature = h.version === 1 ? magic : protectedMagic;
      const length = new Uint8Array(4);
      new DataView(length.buffer).setUint32(0, json.length);
      const initial = new Uint8Array(signature.length + 4 + json.length);
      initial.set(signature);
      initial.set(length, signature.length);
      initial.set(json, signature.length + 4);
      await result.output.write(initial);
      result.size = initial.length;
      result.root = await bytesHash(initial);
      return result;
    } finally {
      raw.fill(0);
    }
  }
  abort(): void {
    this.finished = true;
    void this.output.dispose().catch(() => {
      console.warn(t('Temporary backup file cleanup pending.'));
    });
    this.records.length = 0;
    this.ids.clear();
  }
  async add(input: BackupRecord, guard: () => void): Promise<void> {
    guard();
    if (this.finished) throw new Error('Backup already ended.');
    const row = backupRecord(input),
      identity = recordKey(row);
    if (this.ids.has(identity) || this.records.length >= backupItemLimit)
      throw new Error('Duplicate records or selection over the limit.');
    const bytes = serializeRecord(row);
    try {
      if (bytes.length > backupRecordLimit)
        throw new Error('Backup record exceeds the limit.');
      const start = this.index;
      for (let offset = 0; offset < bytes.length; offset += backupChunk) {
        guard();
        await this.append(1, bytes.subarray(offset, offset + backupChunk));
      }
      this.records.push({
        type: row.type,
        id: row.id,
        hash: row.hash,
        start,
        parts: this.index - start,
        bytes: bytes.length,
        digest: await bytesHash(bytes),
      });
      this.ids.add(identity);
    } finally {
      bytes.fill(0);
    }
  }
  private async append(kind: number, bytes: Uint8Array): Promise<void> {
    if (this.index >= backupFrameLimit - 1 && kind === 1)
      throw new Error('Backup parts exceed the limit.');
    const sealed = await cipher(
        this.key,
        { binding: this.binding, index: this.index, kind },
        bytes,
      ),
      p = prefix(kind, sealed.length);
    if (this.size + p.length + sealed.length > backupLimit)
      throw new Error('Backup exceeds the 4 GiB per-file limit.');
    const frame = new Uint8Array(p.length + sealed.length);
    frame.set(p);
    frame.set(sealed, p.length);
    await this.output.write(frame);
    this.size += frame.length;
    this.root = await chain(this.root, frame);
    this.index++;
  }
  async finish(omitted: string[], guard: () => void): Promise<Blob> {
    guard();
    if (this.finished || !this.records.length)
      throw new Error('No content included.');
    if (omitted.length > backupItemLimit)
      throw new Error('Report exceeds the limit.');
    const report: BackupReport = {
      version: 1,
      created: new Date().toISOString(),
      records: this.records,
      omitted,
      root: this.root,
    };
    const bytes = encoder.encode(JSON.stringify(report));
    try {
      if (bytes.length > backupReportLimit)
        throw new Error('Backup report exceeds the limit.');
      await this.append(2, bytes);
      guard();
      this.finished = true;
      return await this.output.finish();
    } finally {
      bytes.fill(0);
    }
  }
}
function backupVersion(start: Uint8Array): 1 | 2 {
  if (magic.every((byte, index) => start[index] === byte)) return 1;
  if (protectedMagic.every((byte, index) => start[index] === byte)) return 2;
  throw new Error('Unsupported backup file.');
}
async function readBackupHeader(file: Blob, account: string) {
  if (file.size < 64 || file.size > backupLimit)
    throw new Error('Backup empty or larger than 4 GiB.');
  const start = await read(file, 0, 12);
  const version = backupVersion(start);
  const length = new DataView(start.buffer).getUint32(8);
  if (
    length > (version === 1 ? 4096 : protectedBackupHeaderLimit) ||
    length < 100
  )
    throw new Error('Invalid header.');
  const raw = decoder.decode(await read(file, 12, length)),
    h = header(JSON.parse(raw) as unknown);
  if (h.version !== version || canonical(h) !== raw || h.accountId !== account)
    throw new Error(
      'Backup belongs to another account or has an invalid header.',
    );
  return { h, length };
}
export class BackupReader {
  readonly report: BackupReport;
  readonly hash: string;
  readonly id: string;
  readonly targets: BackupTarget[] = [];
  private readonly h: Header;
  private readonly binding: FrameBinding;
  private readonly key: CryptoKey;
  private readonly file: Blob;
  private readonly frames: Frame[];
  private closed = false;
  private groupsComplete = true;
  get complete(): boolean {
    return (
      this.report.omitted.length === 0 &&
      this.groupsComplete &&
      this.targets.length ===
        this.report.records.filter(
          (r) =>
            r.type === 'message' ||
            r.type === 'vault' ||
            r.type === 'dm-message',
        ).length
    );
  }
  private constructor(input: {
    h: Header;
    binding: FrameBinding;
    key: CryptoKey;
    file: Blob;
    frames: Frame[];
    report: BackupReport;
    hash: string;
  }) {
    this.h = input.h;
    this.binding = input.binding;
    this.key = input.key;
    this.file = input.file;
    this.frames = input.frames;
    this.report = input.report;
    this.hash = input.hash;
    this.id = input.h.id;
  }
  close(): void {
    this.closed = true;
    this.targets.length = 0;
  }
  static async open(
    a: VaultAuthority,
    file: Blob,
    guard: () => void,
    protection?: BackupKeyProtection,
  ): Promise<BackupReader> {
    const { h, length } = await readBackupHeader(file, a.session.accountId);
    const secret = await openBackupHeader(a, h, protection);
    if (secret.length !== 32) throw new Error('Invalid backup key.');
    let key: CryptoKey;
    try {
      key = await crypto.subtle.importKey(
        'raw',
        Uint8Array.from(secret),
        'AES-GCM',
        false,
        ['decrypt'],
      );
    } finally {
      secret.fill(0);
    }
    const binding = await frameBinding(h);
    const scanned = await scan({
      binding,
      key,
      file,
      start: 12 + length,
      guard,
    });
    const result = new BackupReader({ h, binding, key, file, ...scanned });
    await result.validate(guard);
    guard();
    return result;
  }
  async read(index: number): Promise<BackupRecord> {
    if (this.closed) throw new Error('Backup closed.');
    const info = recordInfoAt(this.report, index);
    const bytes = new Uint8Array(info.bytes);
    let offset = 0;
    try {
      for (let part = 0; part < info.parts; part++) {
        const frame = dataFrameAt(this.frames, info.start + part);
        const opened = await decipher(
          this.key,
          { binding: this.binding, index: info.start + part, kind: 1 },
          await read(this.file, frame.offset, frame.length),
        );
        if (offset + opened.length > bytes.length)
          throw new Error('Item exceeds the limit.');
        bytes.set(opened, offset);
        offset += opened.length;
        opened.fill(0);
      }
      await verifyRecordBytes(bytes, offset, info);
      const row = deserializeRecord(bytes);
      if (
        row.type !== info.type ||
        row.id !== info.id ||
        row.hash !== info.hash
      )
        throw new Error('Item differs from the report.');
      return row;
    } finally {
      bytes.fill(0);
    }
  }
  private async validate(guard: () => void): Promise<void> {
    const media = new Set<string>();
    const groups = new Set<string>();
    for (let index = 0; index < this.report.records.length; index++) {
      guard();
      const row = await this.read(index);
      await this.validateContent(row, groups, media);
    }
    for (let index = 0; index < this.report.records.length; index++) {
      guard();
      const row = await this.read(index);
      if (row.type === 'group-message') this.checkGroupCopy(row, groups, media);
      const target = cleanupTarget(row, media);
      if (target) this.targets.push(target);
    }
  }
  private async validateContent(
    row: BackupRecord,
    groups: Set<string>,
    media: Set<string>,
  ): Promise<void> {
    if (
      (row.type === 'account' || row.type === 'dm-identity') &&
      (await bytesHash(encoder.encode(row.value))) !== row.hash
    )
      throw new Error('Backup profile tampered with.');
    if (row.type === 'group') {
      if ((await groupSnapshotHash(row)) !== row.hash)
        throw new Error('Group metadata tampered with.');
      groups.add(row.state.groupId);
    }
    if (isMediaRecord(row)) {
      if ((await bytesHash(base64(row.bytes, chatFileLimit))) !== row.hash)
        throw new Error('Backup media tampered with.');
      media.add(
        row.type === 'dm-media'
          ? `dm:${row.self}:${row.message}:${row.id}:${row.hash}`
          : row.type === 'media'
            ? `${row.message}:${row.id}:${row.hash}`
            : `${row.groupId}:${row.message}:${row.id}:${row.hash}`,
      );
    }
  }
  private checkGroupCopy(
    row: Extract<BackupRecord, { type: 'group-message' }>,
    groups: ReadonlySet<string>,
    media: ReadonlySet<string>,
  ): void {
    if (row.own !== (row.sender === this.h.accountId))
      throw new Error('Group origin differs from the backup account.');
    if (!groups.has(row.groupId)) this.groupsComplete = false;
    if (row.kind !== 'attachment') return;
    const content = attachmentContent(JSON.parse(row.text) as unknown);
    if (
      contentRefs(content).some(
        (ref) => !media.has(`${row.groupId}:${row.id}:${ref.id}:${ref.hash}`),
      )
    )
      this.groupsComplete = false;
  }
}
function isMediaRecord(
  row: BackupRecord,
): row is Extract<
  BackupRecord,
  { type: 'media' | 'group-media' | 'dm-media' }
> {
  return ['media', 'group-media', 'dm-media'].includes(row.type);
}
async function read(
  file: Blob,
  offset: number,
  length: number,
): Promise<Uint8Array<ArrayBuffer>> {
  if (offset + length > file.size) throw new Error('Backup truncated.');
  return new Uint8Array(
    await file.slice(offset, offset + length).arrayBuffer(),
  );
}
function recordInfoAt(report: BackupReport, index: number): RecordInfo {
  const info = report.records[index];
  if (!info) throw new Error('Backup item missing.');
  return info;
}
function dataFrameAt(frames: Frame[], index: number): Frame {
  const frame = frames[index];
  if (!frame || frame.kind !== 1) throw new Error('Backup part missing.');
  return frame;
}
async function verifyRecordBytes(
  bytes: Uint8Array,
  offset: number,
  info: RecordInfo,
): Promise<void> {
  if (offset !== info.bytes || (await bytesHash(bytes)) !== info.digest)
    throw new Error('Corrupted item.');
}
function frameLength(p: Uint8Array): { kind: number; length: number } {
  const kind = p[0],
    length = new DataView(p.buffer, p.byteOffset, p.byteLength).getUint32(1);
  if (
    (kind !== 1 && kind !== 2) ||
    length < 29 ||
    length > (kind === 1 ? backupChunk : backupReportLimit) + 28
  )
    throw new Error('Invalid backup part.');
  return { kind, length };
}
async function scan(input: {
  binding: FrameBinding;
  key: CryptoKey;
  file: Blob;
  start: number;
  guard: () => void;
}): Promise<{ frames: Frame[]; report: BackupReport; hash: string }> {
  let offset = input.start,
    root = await bytesHash(await read(input.file, 0, offset));
  const frames: Frame[] = [];
  while (offset < input.file.size) {
    input.guard();
    if (frames.length >= backupFrameLimit)
      throw new Error('Backup parts exceed the limit.');
    const { kind, length } = frameLength(await read(input.file, offset, 5));
    const plaintext = await decipher(
      input.key,
      { binding: input.binding, index: frames.length, kind },
      await read(input.file, offset + 5, length),
    );
    const next = await chain(root, await read(input.file, offset, 5 + length));
    frames.push({ offset: offset + 5, length, kind });
    offset += 5 + length;
    if (kind === 2)
      return finishScan({
        plaintext,
        file: input.file,
        offset,
        frames,
        root,
        hash: next,
      });
    plaintext.fill(0);
    root = next;
  }
  throw new Error('Final report missing.');
}
function finishScan(c: {
  plaintext: Uint8Array;
  file: Blob;
  offset: number;
  frames: Frame[];
  root: string;
  hash: string;
}) {
  try {
    if (c.offset !== c.file.size)
      throw new Error('Data after backup completion.');
    const report = parseReport(
      JSON.parse(decoder.decode(c.plaintext)) as unknown,
      c.frames.length - 1,
    );
    if (report.root !== c.root)
      throw new Error('Backup incomplete or reordered.');
    return { frames: c.frames, report, hash: c.hash };
  } finally {
    c.plaintext.fill(0);
  }
}
function reportFields(d: Record<string, unknown>): {
  created: string;
  records: unknown[];
  omitted: string[];
} {
  if (
    d['version'] !== 1 ||
    typeof d['created'] !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T.{12,24}Z$/u.test(d['created'])
  )
    throw new Error('Invalid report.');
  const records = d['records'],
    omitted = d['omitted'];
  if (
    !Array.isArray(records) ||
    !records.length ||
    records.length > backupItemLimit
  )
    throw new Error('Records exceed the limit.');
  if (
    !Array.isArray(omitted) ||
    omitted.length > backupItemLimit ||
    omitted.some((v) => typeof v !== 'string' || v.length > 160)
  )
    throw new Error('Invalid omissions report.');
  return { created: d['created'], records, omitted: omitted as string[] };
}
function parseInfo(value: unknown): RecordInfo {
  const r = object(value);
  keys(r, ['type', 'id', 'hash', 'start', 'parts', 'bytes', 'digest']);
  if (
    ![
      'vault',
      'message',
      'media',
      'account',
      'group',
      'group-message',
      'group-media',
      'dm-message',
      'dm-media',
      'dm-identity',
    ].includes(String(r['type']))
  )
    throw new Error('Unsupported record.');
  return {
    type: r['type'] as BackupRecord['type'],
    id: uuid(r['id']),
    hash: fingerprint(r['hash']),
    start: integer(r['start'], backupFrameLimit),
    parts: integer(r['parts'], backupRecordParts),
    bytes: integer(r['bytes'], backupRecordLimit),
    digest: fingerprint(r['digest']),
  };
}
function parseReport(input: unknown, frames: number): BackupReport {
  const d = object(input);
  keys(d, ['version', 'created', 'records', 'omitted', 'root']);
  const fields = reportFields(d);
  let next = 0;
  const ids = new Set<string>();
  const records = fields.records.map((v) => {
    const result = parseInfo(v),
      id = recordKey(result);
    if (
      ids.has(id) ||
      result.start !== next ||
      result.parts === 0 ||
      result.bytes === 0 ||
      result.parts !== Math.ceil(result.bytes / backupChunk)
    )
      throw new Error('Records duplicated, omitted or over the limit.');
    ids.add(id);
    next += result.parts;
    return result;
  });
  if (next !== frames) throw new Error('Unrelated parts in the report.');
  return {
    version: 1,
    created: fields.created,
    records,
    omitted: fields.omitted,
    root: fingerprint(d['root']),
  };
}
