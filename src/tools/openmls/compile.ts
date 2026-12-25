import { execFile } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { openMlsCrate, openMlsOutputs } from './provenance.ts';
import type { VendoredCrate } from './provenance.ts';

export const toolchain = {
  rustc: '1.95.0 (59807616e 2026-04-14)',
  wasmBindgen: '0.2.130',
};
const target = 'wasm32-unknown-unknown';
const exec = promisify(execFile);

async function run(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<string> {
  try {
    const { stdout } = await exec(command, args, {
      ...options,
      maxBuffer: 32 * 1024 * 1024,
      timeout: 15 * 60_000,
    });
    return stdout;
  } catch (error) {
    const { stderr } = error as { stderr?: unknown };
    if (typeof stderr === 'string') process.stderr.write(stderr);
    throw new Error(`Messaging library step failed: ${args[0]}`, {
      cause: error,
    });
  }
}

/** Fixed names replace this machine's folders inside the module, so the same
 * sources give the same bytes anywhere and no local path is published. */
async function compilerEnvironment(root: string): Promise<{
  env: NodeJS.ProcessEnv;
  cargoHome: string;
}> {
  // A fresh machine has no such folder until cargo runs for the first time.
  const configured = process.env['CARGO_HOME'] ?? join(homedir(), '.cargo');
  await mkdir(configured, { recursive: true });
  const cargoHome = await realpath(configured);
  const env: NodeJS.ProcessEnv = { ...process.env, CARGO_HOME: cargoHome };
  delete env['RUSTFLAGS'];
  delete env['CARGO_BUILD_RUSTFLAGS'];
  env['CARGO_ENCODED_RUSTFLAGS'] = [
    `--remap-path-prefix=${root}=/0xdmme`,
    `--remap-path-prefix=${cargoHome}=/cargo`,
  ].join('\u001f');
  return { env, cargoHome };
}

async function requireToolchain(
  bindgen: string,
  options: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<void> {
  const rustc = await run(
    process.env['RUSTC'] ?? 'rustc',
    ['--version'],
    options,
  );
  const wasmBindgen = await run(bindgen, ['--version'], options);
  if (
    rustc.trim() !== `rustc ${toolchain.rustc}` ||
    wasmBindgen.trim().split(' ')[1] !== toolchain.wasmBindgen
  )
    throw new Error(
      `The messaging library needs rustc ${toolchain.rustc} and wasm-bindgen ${toolchain.wasmBindgen}.`,
    );
}

/** Cargo mixes the host name printed by `rustc -vV` into every symbol name.
 * One fixed name lets Mac and Linux produce the same module; every other
 * request reaches the real compiler unchanged. */
async function hostIndependentCompiler(work: string): Promise<string> {
  const path = join(work, 'rustc');
  await writeFile(
    path,
    `#!/bin/sh
if [ "$1" = "-vV" ]; then
  version=$("$OPENMLS_RUSTC" -vV) || exit 1
  printf '%s\\n' "$version" | sed 's/^host: .*/host: x86_64-unknown-linux-gnu/'
else
  exec "$OPENMLS_RUSTC" "$@"
fi
`,
    { mode: 0o700 },
  );
  return path;
}

function requireNoLocalPath(name: string, bytes: Buffer, folders: string[]) {
  const found = [...folders, '/Users/', '/home/'].find((folder) =>
    bytes.includes(folder),
  );
  if (found) throw new Error(`Local path left in ${name}.`);
}

/** Compiles from a clean temporary folder and returns the published files. */
export async function compileOpenMls(root: URL): Promise<Map<string, Buffer>> {
  const directory = await realpath(fileURLToPath(root));
  const cwd = join(directory, openMlsCrate);
  const bindgen = process.env['OPENMLS_WASM_BINDGEN'] ?? 'wasm-bindgen';
  const { env, cargoHome } = await compilerEnvironment(directory);
  await requireToolchain(bindgen, { cwd, env });
  const work = await realpath(await mkdtemp(join(tmpdir(), 'openmls-build-')));
  try {
    await run('cargo', ['build', '--locked', '--release', '--target', target], {
      cwd,
      env: {
        ...env,
        CARGO_TARGET_DIR: join(work, 'target'),
        OPENMLS_RUSTC: process.env['RUSTC'] ?? 'rustc',
        RUSTC: await hostIndependentCompiler(work),
      },
    });
    const module = join(
      work,
      'target',
      target,
      'release/zeroxdmme_openmls_messaging.wasm',
    );
    await run(
      bindgen,
      [
        module,
        ...['--target', 'web', '--no-typescript', '--remove-name-section'],
        ...['--out-dir', join(work, 'out'), '--out-name', 'openmls-pilot'],
      ],
      { cwd, env },
    );
    const files = new Map<string, Buffer>();
    for (const name of openMlsOutputs) {
      const bytes = await readFile(join(work, 'out', name));
      requireNoLocalPath(name, bytes, [directory, cargoHome, work]);
      files.set(name, bytes);
    }
    return files;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

async function crateTree(
  root: URL,
  edges: string,
): Promise<Map<string, string>> {
  const directory = await realpath(fileURLToPath(root));
  const { env } = await compilerEnvironment(directory);
  const output = await run(
    'cargo',
    [
      ...['tree', '--locked', '--target', target, '--edges', edges],
      ...['--prefix', 'none', '--no-dedupe', '--format', '{p}|{l}'],
    ],
    { cwd: join(directory, openMlsCrate), env },
  );
  const crates = new Map<string, string>();
  for (const line of output.split('\n')) {
    const match = /^(\S+) v(\S+)( \(proc-macro\))?\|(.+)$/u.exec(line);
    if (match) crates.set(`${match[1]}@${match[2]}`, match[4]!);
  }
  return crates;
}

/** The exact registry packages that enter the module or its build. */
export async function resolvedCrates(
  root: URL,
  locked: ReadonlyMap<string, string>,
): Promise<VendoredCrate[]> {
  const shipped = await crateTree(root, 'normal');
  const all = await crateTree(root, 'normal,build');
  return [...all].sort().map(([id, license]) => {
    const [name, version] = id.split('@') as [string, string];
    const checksum = locked.get(id);
    if (!checksum) throw new Error(`Package missing from the lockfile: ${id}`);
    const use = shipped.has(id) ? 'shipped' : 'build';
    return { name, version, checksum, license, use };
  });
}
