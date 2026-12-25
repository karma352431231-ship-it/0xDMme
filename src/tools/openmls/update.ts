/** Rebuilds the vendored library after a reviewed source or version change. */
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { sourceTar } from '../source-tar.ts';
import { compileOpenMls, resolvedCrates, toolchain } from './compile.ts';
import { openMlsNotices } from './notices.ts';
import {
  lockedCrates,
  openMlsCrate,
  openMlsVendor,
  sha256,
} from './provenance.ts';
import type { OpenMlsProvenance } from './provenance.ts';

const root = new URL('../../../', import.meta.url);
const vendor = new URL(openMlsVendor, root);

async function registryCache(): Promise<string> {
  const cache = join(
    process.env['CARGO_HOME'] ?? join(homedir(), '.cargo'),
    'registry/cache',
  );
  const [index] = (await readdir(cache)).filter((name) =>
    name.startsWith('index.crates.io-'),
  );
  if (!index) throw new Error('The crates.io package cache is missing.');
  return join(cache, index);
}

const lockfile = await readFile(new URL(`${openMlsCrate}Cargo.lock`, root));
const compiled = await compileOpenMls(root);
const crates = await resolvedCrates(root, lockedCrates(lockfile.toString()));
const cache = await registryCache();
const archives = crates.map(({ name, version }) => `${name}-${version}.crate`);
for (const [index, name] of archives.entries())
  if (sha256(await readFile(join(cache, name))) !== crates[index]!.checksum)
    throw new Error(`Package differs from the lockfile: ${name}`);

const outputs = new Map<string, Uint8Array>(compiled);
outputs.set(
  'THIRD-PARTY-NOTICES.txt',
  Buffer.from(
    await openMlsNotices(root, crates, ({ name, version }) =>
      join(cache, `${name}-${version}.crate`),
    ),
  ),
);
const sources = gzipSync(await sourceTar(cache, archives), { level: 9 });
// The operating system byte is the only part of the header that varies.
sources[9] = 255;
outputs.set('preferred-source.tar.gz', sources);
await mkdir(vendor, { recursive: true });
for (const [name, bytes] of outputs)
  await writeFile(new URL(name, vendor), bytes);
const provenance: OpenMlsProvenance = {
  toolchain,
  lockfile: sha256(lockfile),
  files: Object.fromEntries(
    [...outputs].map(([name, bytes]) => [name, sha256(bytes)]),
  ),
  crates,
};
await writeFile(
  new URL('provenance.json', vendor),
  `${JSON.stringify(provenance, null, 2)}\n`,
);
process.stdout.write(
  `Messaging library updated: ${crates.length} packages, ${outputs.size} files.\n`,
);
