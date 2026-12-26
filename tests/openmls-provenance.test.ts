import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { openMlsAssets } from '../src/tools/openmls/assets.ts';
import { reviewedCrateLicenses } from '../src/tools/openmls/licenses.ts';
import {
  openMlsCrate,
  readOpenMlsFile,
  readOpenMlsProvenance,
  sha256,
} from '../src/tools/openmls/provenance.ts';

const root = new URL('../', import.meta.url);
const provenance = await readOpenMlsProvenance(root);
const lockfile = await readFile(new URL(`${openMlsCrate}Cargo.lock`, root), {
  encoding: 'utf8',
});

await test('the message protection library ships reviewed bytes, notices and sources without local paths', async () => {
  const { files, sources } = await openMlsAssets(root);
  for (const name of files.keys())
    if (!name.startsWith('openmls-pilot'))
      assert.ok(
        sources.some(({ href }) => href === `/${name}`),
        name,
      );
  const module = Buffer.from(files.get('openmls-pilot.wasm')!);
  for (const folder of ['/Users/', '/home/', '/private/'])
    assert.equal(module.includes(folder), false);
  const notices = await readOpenMlsFile(
    root,
    provenance,
    'THIRD-PARTY-NOTICES.txt',
  );
  for (const { name, version } of provenance.crates)
    assert.ok(notices.includes(`${name} ${version} (`), name);
  await assert.rejects(
    readOpenMlsFile(root, { ...provenance, files: {} }, 'openmls-pilot.js'),
    /changed without review/u,
  );
});

await test('the license check covers every package and refuses unreviewed changes', () => {
  assert.ok(reviewedCrateLicenses(provenance, lockfile).size);
  const [first, ...rest] = provenance.crates;
  const withFirst = (change: object) => ({
    ...provenance,
    crates: [{ ...first!, ...change }, ...rest],
  });
  assert.throws(
    () => reviewedCrateLicenses(withFirst({ license: 'AGPL-3.0' }), lockfile),
    /requires a license review/u,
  );
  // File-level copyleft is accepted only for the exact reviewed versions.
  assert.throws(
    () => reviewedCrateLicenses(withFirst({ license: 'MPL-2.0' }), lockfile),
    /requires a license review/u,
  );
  assert.throws(
    () => reviewedCrateLicenses(withFirst({ checksum: '0' }), lockfile),
    /differs from the lockfile/u,
  );
  const changed = `${lockfile}\n`;
  assert.throws(
    () => reviewedCrateLicenses(provenance, changed),
    /changed without an update/u,
  );
  assert.throws(
    () =>
      reviewedCrateLicenses(
        { ...provenance, lockfile: sha256(''), crates: [] },
        '',
      ),
    /packages are missing/u,
  );
});
