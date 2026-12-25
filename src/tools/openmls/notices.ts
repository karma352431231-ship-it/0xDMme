import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { openMlsVendor, sha256 } from './provenance.ts';
import type { VendoredCrate } from './provenance.ts';

const exec = promisify(execFile);
const noticeFile =
  /^[^/]+\/(?:licen[sc]e|copying|copyright|notice|unlicense)[^/]*$/iu;

/** Packages published without a license file, by upstream project. The texts
 * come from the project's repository or are the license's standard text. */
const upstreamTexts = [
  { packages: /^openmls(?:_|$)/u, license: 'MIT', file: 'LICENSE-OPENMLS.txt' },
  { packages: /^hpke-rs(?:-|$)/u, license: 'MPL-2.0', file: 'LICENSE-MPL.txt' },
  {
    packages: /^libcrux-/u,
    license: 'Apache-2.0',
    file: 'LICENSE-APACHE.txt',
  },
];

async function packagedNotices(archive: string): Promise<string[]> {
  const { stdout } = await exec('tar', ['-tzf', archive]);
  const names = stdout.split('\n').filter((name) => noticeFile.test(name));
  const texts: string[] = [];
  for (const name of names.sort())
    texts.push((await exec('tar', ['-xOzf', archive, name])).stdout);
  return texts;
}

async function upstreamNotice(
  root: URL,
  { name, license }: VendoredCrate,
): Promise<string> {
  const entry = upstreamTexts.find(
    (item) => item.packages.test(name) && item.license === license,
  );
  if (!entry) throw new Error(`Package needs a license text: ${name}`);
  return readFile(new URL(openMlsVendor + entry.file, root), 'utf8');
}

/** One file with every notice, each distinct text written once. */
export async function openMlsNotices(
  root: URL,
  crates: readonly VendoredCrate[],
  archiveOf: (crate: VendoredCrate) => string,
): Promise<string> {
  const texts = new Map<string, { text: string; packages: string[] }>();
  const add = (label: string, text: string) => {
    const normal = `${text.replaceAll('\r\n', '\n').trim()}\n`;
    const key = sha256(normal);
    const entry = texts.get(key) ?? { text: normal, packages: [] };
    entry.packages.push(label);
    texts.set(key, entry);
  };
  for (const file of ['COPYRIGHT-RUST.txt', 'LICENSE-APACHE.txt'])
    add(
      'Rust standard library 1.95.0 (MIT OR Apache-2.0)',
      await readFile(new URL(openMlsVendor + file, root), 'utf8'),
    );
  for (const crate of crates) {
    const label = `${crate.name} ${crate.version} (${crate.license})`;
    const packaged = await packagedNotices(archiveOf(crate));
    if (!packaged.length) packaged.push(await upstreamNotice(root, crate));
    for (const text of packaged) add(label, text);
  }
  const sections = [...texts.values()].map(
    ({ text, packages }) =>
      `${'='.repeat(78)}\n${packages.join('\n')}\n${'-'.repeat(78)}\n${text}`,
  );
  return `Third-party notices of the 0xDMme message protection library\n\n${sections.join('\n')}`;
}
