import { fileURLToPath } from 'node:url';
import { readOpenMlsFile, readOpenMlsProvenance } from './provenance.ts';

const version = '0.10.0-rc.2';
const noticesAsset = `openmls-${version}-notices.txt`;

interface OpenMlsAssets {
  files: ReadonlyMap<string, Uint8Array>;
  /** Entries for the page that lists third-party licenses and sources. */
  sources: readonly { name: string; href: string }[];
}

/** Only a build with message protection enabled carries the library. */
export function protectionAssets(
  root: URL,
  defines: Readonly<Record<string, string>>,
): Promise<OpenMlsAssets> {
  return defines['OPENMLS_RECOVERY_TEST'] === 'true'
    ? openMlsAssets(root)
    : Promise.resolve({ files: new Map(), sources: [] });
}

/** The library, its notices and the sources of every package inside it. */
export async function openMlsAssets(root: URL): Promise<OpenMlsAssets> {
  const provenance = await readOpenMlsProvenance(root);
  const read = (name: string) => readOpenMlsFile(root, provenance, name);
  const sourceHash = provenance.files['preferred-source.tar.gz'];
  if (!sourceHash) throw new Error('Messaging library sources are missing.');
  const sources = `openmls-${version}-sources-${sourceHash.slice(0, 16)}.tar.gz`;
  return {
    files: new Map([
      ['openmls-pilot.js', await read('openmls-pilot.js')],
      ['openmls-pilot.wasm', await read('openmls-pilot_bg.wasm')],
      [noticesAsset, await read('THIRD-PARTY-NOTICES.txt')],
      [sources, await read('preferred-source.tar.gz')],
    ]),
    sources: [
      { name: `OpenMLS ${version} (licenses)`, href: `/${noticesAsset}` },
      { name: `OpenMLS ${version}`, href: `/${sources}` },
    ],
  };
}

/** Service workers cannot import modules dynamically, so their build includes
 * the module that starts the library. */
export function openMlsWorkerInjection(root: URL): string {
  return fileURLToPath(new URL('src/tools/openmls/worker-bindings.mjs', root));
}
