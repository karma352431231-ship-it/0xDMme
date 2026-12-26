import { build } from 'esbuild';
import { mkdir, copyFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
const directory = new URL('../../dist/moderation-evaluation/', import.meta.url);
await mkdir(directory, { recursive: true });
await build({
  entryPoints: ['src/client/moderation-evaluation/index.ts'],
  outfile: fileURLToPath(new URL('client.js', directory)),
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2023',
  minify: true,
  charset: 'utf8',
});
for (const name of ['index.html', 'style.css'])
  await copyFile(
    new URL(`../../infra/moderation-evaluation/${name}`, import.meta.url),
    new URL(name, directory),
  );
process.stdout.write('Experimental evaluation: local interface prepared.\n');
