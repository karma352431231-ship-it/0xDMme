import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

export const openMlsVendor = 'vendor/openmls-0.10.0-rc.2/';
export const openMlsCrate = 'crates/openmls-messaging/';
/** Files the application loads; the build must reproduce them exactly. */
export const openMlsOutputs = [
  'openmls-pilot.js',
  'openmls-pilot_bg.wasm',
] as const;

export interface VendoredCrate {
  name: string;
  version: string;
  checksum: string;
  license: string;
  /** Compiled into the module, or used only while building it. */
  use: 'shipped' | 'build';
}

export interface OpenMlsProvenance {
  toolchain: { rustc: string; wasmBindgen: string };
  lockfile: string;
  files: Record<string, string>;
  crates: VendoredCrate[];
}

export const sha256 = (bytes: Uint8Array | string) =>
  createHash('sha256').update(bytes).digest('hex');

export async function readOpenMlsProvenance(
  root: URL,
): Promise<OpenMlsProvenance> {
  return JSON.parse(
    await readFile(new URL(`${openMlsVendor}provenance.json`, root), 'utf8'),
  ) as OpenMlsProvenance;
}

/** Reads one vendored file and refuses content that was not reviewed. */
export async function readOpenMlsFile(
  root: URL,
  provenance: OpenMlsProvenance,
  name: string,
): Promise<Buffer> {
  const bytes = await readFile(new URL(openMlsVendor + name, root));
  if (provenance.files[name] !== sha256(bytes))
    throw new Error(`Messaging library file changed without review: ${name}`);
  return bytes;
}

/** Registry packages pinned by the lockfile, as `name@version` to checksum. */
export function lockedCrates(lockfile: string): Map<string, string> {
  return new Map(
    [
      ...lockfile.matchAll(
        /name = "([^"]+)"\nversion = "([^"]+)"\nsource = "registry\+[^"]+"\nchecksum = "([a-f0-9]{64})"/gu,
      ),
    ].map(([, name, version, checksum]) => [`${name}@${version}`, checksum!]),
  );
}
