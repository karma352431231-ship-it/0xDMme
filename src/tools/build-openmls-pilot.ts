import { execFile } from 'node:child_process';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'esbuild';

const run = promisify(execFile);
const root = new URL('../../', import.meta.url);
const scratch = new URL('.local/openmls-pilot/', root);
const assets = new URL('assets/', scratch);
const target = new URL('target/', scratch);
await mkdir(assets, { recursive: true });

async function buildWasm(manifest: string, name: string): Promise<void> {
  await run(
    'cargo',
    [
      'build',
      '--locked',
      '--release',
      '--target',
      'wasm32-unknown-unknown',
      '--manifest-path',
      manifest,
      ...(name === 'openmls-pilot'
        ? ['--features', 'group-capacity-probe']
        : []),
    ],
    {
      cwd: root,
      env: { ...process.env, CARGO_TARGET_DIR: fileURLToPath(target) },
    },
  );
  await run(
    process.env['OPENMLS_WASM_BINDGEN'] ?? 'wasm-bindgen',
    [
      fileURLToPath(
        new URL(
          'wasm32-unknown-unknown/release/zeroxdmme_openmls_lab.wasm',
          target,
        ),
      ),
      '--target',
      'web',
      '--out-dir',
      fileURLToPath(assets),
      '--out-name',
      name,
    ],
    { cwd: root },
  );
}

try {
  await buildWasm('experimental/openmls/draft-08/Cargo.toml', 'openmls-pilot');
  await buildWasm('experimental/openmls/Cargo.toml', 'openmls-legacy');
} catch (error: unknown) {
  if (
    error &&
    typeof error === 'object' &&
    'stderr' in error &&
    typeof error.stderr === 'string'
  ) {
    process.stderr.write(error.stderr);
  }
  throw error;
}

await build({
  entryPoints: [
    fileURLToPath(new URL('tests/fixtures/openmls-pilot-browser.ts', root)),
  ],
  outfile: fileURLToPath(new URL('probe.js', assets)),
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2023',
  define: { ATTACHMENT_WORKER_URL: JSON.stringify('/attachment-worker.js') },
});
await build({
  entryPoints: [
    fileURLToPath(new URL('src/client/attachments/worker.ts', root)),
  ],
  outfile: fileURLToPath(new URL('attachment-worker.js', assets)),
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2023',
});
await copyFile(
  new URL(
    'node_modules/@matrix-org/matrix-sdk-crypto-wasm/pkg/matrix_sdk_crypto_wasm_bg.wasm',
    root,
  ),
  new URL('matrix-crypto-18.9.0.wasm', assets),
);
await writeFile(
  new URL('index.html', assets),
  `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'">
<title>0xDMme OpenMLS pilot</title>
<h1>0xDMme OpenMLS pilot</h1>
<output aria-live="polite">Running synthetic direct message and recovery</output>
<script type="module" src="./probe.js"></script>
</html>\n`,
);
process.stdout.write(
  'Built the synthetic browser pilot under .local/openmls-pilot/assets.\n',
);
