import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { t as localizedText } from '../shared/i18n/index.ts';

const t = (source: string) => localizedText(source, [], 'en');

export const licensesPage = 'licenses.html';

interface Component {
  name: string;
  license: string;
  text: string;
}

/** Artwork, fonts and data that do not come from an npm package. */
const vendored: readonly { name: string; license: string; file: string }[] = [
  {
    name: 'Twemoji 17.0.3',
    license: 'CC-BY-4.0',
    file: 'vendor/emoji/LICENSE-GRAPHICS.txt',
  },
  {
    name: 'Unicode Emoji 18.0',
    license: 'Unicode-3.0',
    file: 'vendor/emoji/LICENSE-UNICODE.txt',
  },
  {
    name: 'Unicode CLDR 48.2.3',
    license: 'Unicode-3.0',
    file: 'vendor/emoji/LICENSE-CLDR.txt',
  },
  {
    name: 'Figtree',
    license: 'OFL-1.1',
    file: 'vendor/fonts/LICENSE-FIGTREE.txt',
  },
  { name: 'Sora', license: 'OFL-1.1', file: 'vendor/fonts/LICENSE-SORA.txt' },
  {
    name: 'MetaMask mark',
    license: 'MIT',
    file: 'vendor/wallet-marks/LICENSE-METAMASK.txt',
  },
  {
    name: 'Phantom mark',
    license: 'MIT',
    file: 'vendor/wallet-marks/LICENSE-PHANTOM.txt',
  },
  {
    name: 'Backpack mark',
    license: 'Apache-2.0',
    file: 'vendor/wallet-marks/LICENSE-BACKPACK.txt',
  },
];

function escape(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/** The package directories behind the bundled files, nested ones included. */
export function bundledPackages(inputs: Iterable<string>): string[] {
  const directories = new Set<string>();
  for (const input of inputs) {
    const directory = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//u.exec(input);
    if (directory?.[1]) directories.add(directory[1]);
  }
  return [...directories].sort();
}

/** A bundled package without its notice must stop the build, not disappear. */
async function packageComponent(
  root: string,
  directory: string,
): Promise<Component> {
  const data = JSON.parse(
    await readFile(join(root, directory, 'package.json'), 'utf8'),
  ) as { name?: unknown; version?: unknown; license?: unknown };
  const files = (await readdir(join(root, directory)))
    .filter((name) => /^(?:licen[cs]e|notice|copying)/iu.test(name))
    .sort();
  if (
    typeof data.name !== 'string' ||
    typeof data.version !== 'string' ||
    typeof data.license !== 'string' ||
    !files.length
  )
    throw new Error(`Bundled package without a license notice: ${directory}`);
  const texts = await Promise.all(
    files.map((name) => readFile(join(root, directory, name), 'utf8')),
  );
  return {
    name: `${data.name} ${data.version}`,
    license: data.license,
    text: texts.join('\n\n'),
  };
}

function componentMarkup(component: Component): string {
  return `<details><summary><strong>${escape(component.name)}</strong> <code>${escape(component.license)}</code></summary><pre translate="no">${escape(component.text.trim())}</pre></details>`;
}

/**
 * Notices of the third-party work inside the app, and where to get the
 * original sources of the parts whose licenses require offering them.
 */
export async function frontendLicenses(
  root: string,
  inputs: Iterable<string>,
  document: {
    script: string;
    style: string;
    sources: readonly { name: string; href: string }[];
  },
): Promise<Uint8Array> {
  const packages = await Promise.all(
    bundledPackages(inputs).map((path) => packageComponent(root, path)),
  );
  const assets = await Promise.all(
    vendored.map(async ({ name, license, file }) => ({
      name,
      license,
      text: await readFile(join(root, file), 'utf8'),
    })),
  );
  const sources = document.sources
    .map(
      ({ name, href }) =>
        `<li><a href="${escape(href)}">${escape(name)}</a></li>`,
    )
    .join('');
  return Buffer.from(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="/icon.svg"><link rel="stylesheet" href="${document.style}"><script type="module" src="${document.script}"></script><title>${t('Open-source licenses · 0xDMme')}</title></head><body><main><a href="/">0xDMme</a><h1>${t('Open-source licenses')}</h1><p>${t('0xDMme includes work by other people. These are their licenses.')}</p>${[...packages, ...assets].map(componentMarkup).join('')}<h2>${t('Original sources')}</h2><p>${t('We use these parts without changes. Their original sources and notices are here:')}</p><ul>${sources}</ul></main></body></html>`,
  );
}
