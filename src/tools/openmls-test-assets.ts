import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

/** The experiment uses the separately prepared and verified WASM build. */
export async function addOpenMlsTestAssets(
  root: URL,
  files: Map<string, Uint8Array>,
): Promise<void> {
  const assets = new URL('.local/openmls-pilot/assets/', root);
  for (const name of ['openmls-pilot', 'openmls-legacy']) {
    files.set(`${name}.js`, await readFile(new URL(`${name}.js`, assets)));
    files.set(
      `${name}.wasm`,
      await readFile(new URL(`${name}_bg.wasm`, assets)),
    );
  }
}

/** Service workers use statically bundled glue because they cannot import modules dynamically. */
export async function openMlsWorkerInjection(root: URL): Promise<string> {
  const source = new URL(
    '.local/openmls-pilot/assets/worker-runtime.mjs',
    root,
  );
  await writeFile(
    source,
    `import * as pilot from './openmls-pilot.js';
import * as legacy from './openmls-legacy.js';
export async function OPENMLS_WORKER_BINDINGS(name) {
  const module = name === 'openmls-pilot' ? pilot : legacy;
  await module.default({ module_or_path: '/' + name + '.wasm' });
  return module;
}
`,
  );
  return fileURLToPath(source);
}
