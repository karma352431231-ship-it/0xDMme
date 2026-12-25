/** Compiles the library from its sources and requires the vendored bytes. */
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { compileOpenMls, resolvedCrates, toolchain } from './compile.ts';
import {
  lockedCrates,
  openMlsCrate,
  readOpenMlsFile,
  readOpenMlsProvenance,
  sha256,
} from './provenance.ts';

const root = new URL('../../../', import.meta.url);
const provenance = await readOpenMlsProvenance(root);
if (!isDeepStrictEqual(provenance.toolchain, toolchain))
  throw new Error('The recorded toolchain differs from the build.');
for (const [name, bytes] of await compileOpenMls(root)) {
  await readOpenMlsFile(root, provenance, name);
  const hash = sha256(bytes);
  if (hash !== provenance.files[name])
    throw new Error(`${name} was not reproduced: ${hash}`);
  process.stdout.write(`${name} ${hash}\n`);
}
const lockfile = await readFile(
  new URL(`${openMlsCrate}Cargo.lock`, root),
  'utf8',
);
const crates = await resolvedCrates(root, lockedCrates(lockfile));
if (!isDeepStrictEqual(crates, provenance.crates))
  throw new Error('The recorded packages differ from the build.');
process.stdout.write(
  `Messaging library reproduced from ${crates.length} pinned packages.\n`,
);
