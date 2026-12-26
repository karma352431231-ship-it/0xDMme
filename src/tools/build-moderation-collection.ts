import { build } from 'esbuild';
import { mkdir, copyFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const output = new URL('../../dist/moderation-collection/', import.meta.url);
await mkdir(output, { recursive: true });
await build({
  entryPoints: ['src/client/moderation-collection/index.ts'],
  outfile: fileURLToPath(new URL('client.js', output)),
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2023',
  minify: true,
  charset: 'utf8',
});
for (const name of ['index.html', 'style.css'])
  await copyFile(
    new URL(`../../infra/moderation-collection/${name}`, import.meta.url),
    new URL(name, output),
  );
process.stdout.write('Private collection gallery prepared.\n');
