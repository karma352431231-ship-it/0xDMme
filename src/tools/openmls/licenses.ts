import { readFile } from 'node:fs/promises';
import {
  lockedCrates,
  openMlsCrate,
  readOpenMlsFile,
  readOpenMlsProvenance,
  sha256,
} from './provenance.ts';
import type { OpenMlsProvenance } from './provenance.ts';

/** License expressions compatible with the GPL-3.0-only application. */
const reviewed = new Set([
  'MIT',
  'Apache-2.0',
  'BSD-3-Clause',
  'MIT OR Apache-2.0',
  'Apache-2.0 OR MIT',
  'MIT/Apache-2.0',
  'Unlicense OR MIT',
  'BSD-2-Clause OR Apache-2.0 OR MIT',
  '(MIT OR Apache-2.0) AND Unicode-3.0',
]);
/** File-level copyleft, reviewed for these exact versions: the sources ship
 * unmodified and carry no "Incompatible With Secondary Licenses" notice. */
const reviewedMpl = new Set([
  'hpke-rs@0.8.2',
  'hpke-rs-crypto@0.8.1',
  'hpke-rs-rust-crypto@0.8.1',
]);

/** Every package in the module must match the lockfile and have a reviewed
 * license. Returns how many packages use each license. */
export function reviewedCrateLicenses(
  provenance: OpenMlsProvenance,
  lockfile: string,
): Map<string, number> {
  if (provenance.lockfile !== sha256(lockfile))
    throw new Error('Messaging library packages changed without an update.');
  const locked = lockedCrates(lockfile);
  const counts = new Map<string, number>();
  for (const { name, version, checksum, license } of provenance.crates) {
    const id = `${name}@${version}`;
    if (locked.get(id) !== checksum)
      throw new Error(`Package differs from the lockfile: ${id}`);
    if (
      !reviewed.has(license) &&
      !(license === 'MPL-2.0' && reviewedMpl.has(id))
    )
      throw new Error(`Package requires a license review: ${id} (${license})`);
    counts.set(license, (counts.get(license) ?? 0) + 1);
  }
  if (!counts.size) throw new Error('Messaging library packages are missing.');
  return counts;
}

export async function checkOpenMlsLicenses(
  root: URL,
): Promise<Map<string, number>> {
  const provenance = await readOpenMlsProvenance(root);
  for (const name of Object.keys(provenance.files))
    await readOpenMlsFile(root, provenance, name);
  return reviewedCrateLicenses(
    provenance,
    await readFile(new URL(`${openMlsCrate}Cargo.lock`, root), 'utf8'),
  );
}
