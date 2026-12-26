import { gzipSync } from 'node:zlib';
import { lstat, readdir } from 'node:fs/promises';
import { resolve, relative, sep } from 'node:path';

import { sourceTar } from './source-tar.ts';
// File-count growth stays inside the existing 24 MiB expanded archive budget.
const maximumSourceFiles = 2048;
const authored = [
  'src/client/reopen-cache',
  'src/client/media-preview',
  'src/client/inline-video',
  'src/client/chat-video',
  'src/client/media-retention',
  'src/shared/base64',
  'src/shared/account-activity',
  'src/shared/account-wallets',
  'src/client/account-wallets',
  'src/client/device-labels',
  'src/client/settings-ui',
  'src/client/sign-in',
  'src/client/welcome',
  'src/client/native-app',
  'src/client/phone-back',
  'src/client/wallet-signer',
  'src/client/view-once-media-buffer',
  'src/client/view-once',
  'src/client/view-once-preparation',
  'src/client/view-once-ui',
  'src/client/view-once-media',
  'src/shared/view-once',
  'src/shared/group-view-once',
  'src/client/group-view-once',
  'src/client/attachment-submissions',
  'src/client/mobile-entry',
  'src/client/installed-runtime',
  'src/client/application-origin',
  'src/client/api-transport',
  'src/client/connectivity',
  'src/client/native-api',
  'src/shared/content-policy',
  'src/tools/frontend-assets.ts',
  'src/client/public-traffic',
  'src/shared/engagement-metrics',
  'src/shared/i18n',
  'src/shared/app-routes',
  'src/shared/chat-sync-diagnostics',
  'src/client/chat-sync-diagnostics',
  'src/client/synchronization-work',
  'src/client/synchronization-diagnostics',
  'src/shared/community-address',
  'src/client/app-navigation',
  'src/client/language',
  'src/client/language-record',
  'src/client/vault-labels',
  'src/client/message-state',
  'src/tools/frontend-localization.ts',
  'src/tools/frontend-compression.ts',
  'src/shared/public-asset-encoding',
  'src/client/public-search',
  'src/client/public-mentions',
  'src/shared/public-mentions',
  'src/shared/mention-notifications',
  'src/shared/public-upvotes',
  'src/shared/follow-notices',
  'src/client/public-identity',
  'src/shared/community-name',
  'src/shared/moderation-details',
  'src/client/api-response',
  'src/client/message-menu',
  'src/client/message-selection',
  'src/client/message-removal-batch',
  'src/client/conversation-menu',
  'src/shared/dm-deletion',
  'src/client/menu-icons',
  'src/client/message-inline-editor',
  'src/client/message-forward',
  'src/client/message-presentation',
  'src/shared/message-presentation',
  'src/shared/message-sync',
  'src/client/transient-menu',
  'src/client/scrollbars',
  'src/client/margin-scroll',
  'src/client/display-scale',
  'src/client/phone-viewport',
  'src/client/history-window',
  'src/shared/community-followers',
  'src/client/moderation-evaluation',
  'src/shared/moderation-evaluation',
  'src/client/public-media',
  'src/client/image-viewer',
  'src/client/image-editor-preview',
  'src/client/interaction-queue',
  'src/shared/post-media',
  'src/shared/public-media',
  'src/client/external-video',
  'src/client/external-media',
  'src/shared/external-video',
  'src/shared/public-moderation',
  'src/client/community-media',
  'src/shared/community-media',
  'src/shared/gif-inspection',
  'src/shared/mp4-inspection',
  'src/shared/social-media',
  'src/client/social-media',
  'src/client/social-backups',
  'src/shared/social-dm',
  'src/client/social-dm',
  'src/client/social-directory',
  'src/shared/community-discovery',
  'src/shared/post-search',
  'src/shared/community-ranking',
  'src/shared/account-ranking',
  'src/shared/community-classification',
  'src/shared/community-discussion',
  'src/shared/community-posts',
  'src/shared/post-sharing',
  'src/shared/public-notification',
  'src/shared/private-notification',
  'src/shared/community-badges',
  'src/shared/community-views',
  'src/client/communities',
  'src/client/ping',
  'src/client/stickers',
  'src/client/sticker-library',
  'src/client/account-stickers',
  'src/client/sticker-clip',
  'src/shared/stickers',
  'src/shared/public-stickers',
  'src/shared/community-stickers',
  'src/shared/dm-settings',
  'src/client/upload-progress',
  'src/client/image-crop',
  'src/shared/communities',
  'src/client/public-profile',
  'src/client/public-action-guidance',
  'src/client/profile-shortcut',
  'src/client/profile-safety',
  'src/client/link-text',
  'src/client/contract-copy',
  'src/client/loading-placeholder',
  'src/shared/web-link',
  'src/shared/public-profile',
  'src/shared/profile-social',
  'src/shared/profile-mutes',
  'src/shared/public-avatar',
  'src/shared/image-inspection',
  'src/client/calls',
  'src/client/call-identity',
  'src/shared/calls',
  'src/client/wallet-statements',
  'src/client/representatives',
  'src/shared/representatives',
  'src/client/emoji',
  'src/client/gif-search',
  'src/client/toast',
  'src/client/file-drop',
  'src/client/hover-card',
  'src/tools/frontend-emoji.ts',
  'src/tools/frontend-emoji-locales.ts',
  'vendor/emoji/annotations-en.json',
  'vendor/emoji/annotations-zh.json',
  'vendor/emoji/annotationsDerived-en.json',
  'vendor/emoji/annotationsDerived-zh.json',
  'vendor/emoji/README.md',
  'vendor/emoji/LICENSE-GRAPHICS.txt',
  'vendor/emoji/LICENSE-UNICODE.txt',
  'vendor/emoji/LICENSE-CLDR.txt',
  'vendor/fonts/README.md',
  'vendor/fonts/LICENSE-FIGTREE.txt',
  'vendor/fonts/LICENSE-SORA.txt',
  'vendor/wallet-marks',
  'src/tools/frontend-wallet-marks.ts',
  'src/client/daily',
  'src/client/daily-text',
  'src/client/message-actions',
  'src/client/chat-ui',
  'src/client/conversation-preview',
  'src/client/appearance',
  'src/client/preference-events',
  'src/client/account-settings',
  'src/client/activity',
  'src/shared/activity-snapshot',
  'src/client/pull-refresh',
  'src/client/message-search',
  'src/client/message-status',
  'src/client/notification-sound',
  'src/client/push-settings',
  'src/client/message-live',
  'src/shared/live-changes',
  'src/client/voice-audio',
  'src/client/voice-recording',
  'src/client/voice-playback',
  'src/shared/voice',
  'src/shared/daily',
  'src/client/backups',
  'src/client/backup-archive',
  'src/client/local-history',
  'src/client/backup-records',
  'src/client/personal-removals',
  'src/client/groups',
  'src/client/conversation-info',
  'src/client/message-pins',
  'src/client/message-stars',
  'src/client/focus-modality',
  'src/client/media-gallery',
  'src/client/own-removals',
  'src/client/media-memory',
  'src/client/message-session',
  'src/client/message-runtime',
  'src/client/status',
  'src/client/status-crypto',
  'src/client/peer-identity',
  'src/client/send-preparation',
  'src/client/send-material',
  'src/client/own-device-authority',
  'src/client/message-api',
  'src/shared/backups',
  'src/client/attachment-crypto',
  'src/client/attachment-images',
  'src/client/attachments',
  'src/client/attachment-ui',
  'src/shared/attachments',
  'src/client/message-controls',
  'src/client/messages',
  'src/client/text-send',
  'src/client/message-crypto',
  'src/client/message-profile',
  'src/client/message-recovery',
  'src/client/message-visibility',
  'src/client/message-storage',
  'src/shared/messages',
  'src/shared/groups',
  'src/shared/group-messages',
  'src/shared/group-quota',
  'src/shared/group-retention',
  'src/shared/status',
  'src/tools/frontend-matrix-source.ts',
  'src/tools/frontend-source-document.ts',
  'vendor/matrix-crypto-18.9.0/README.md',
  'crates/openmls-messaging',
  'src/tools/openmls',
  ...[
    'README.md',
    'COPYRIGHT-RUST.txt',
    'LICENSE-APACHE.txt',
    'LICENSE-MPL.txt',
    'LICENSE-OPENMLS.txt',
    'THIRD-PARTY-NOTICES.txt',
    'openmls-pilot.js',
    'provenance.json',
  ].map((name) => `vendor/openmls-0.10.0-rc.2/${name}`),
  'src/client/account',
  'src/client/wallet-opening',
  'src/shared/wallet-opening',
  'src/client/account-profile',
  'src/client/contacts',
  'src/client/device-keys',
  'src/client/device-storage',
  'src/client/device-operations',
  'src/client/devices',
  'src/client/device-qr',
  'src/client/device-activity',
  'src/client/vault-authority',
  'src/client/vault-crypto',
  'src/client/vault-storage',
  'src/client/vault-sync',
  'src/client/vault-ui',
  'src/client/app',
  'src/client/openmls-pilot',
  'src/shared/openmls-pilot',
  'src/client/pwa',
  'src/client/phantom-native',
  'src/client/wallet',
  'src/client/wallet-recovery',
  'src/client/recovery-return',
  'src/shared/account',
  'src/shared/contacts',
  'src/shared/devices',
  'src/shared/device-enrollment',
  'src/shared/vault',
  'src/shared/pwa-policy',
  'src/shared/wallet-identity',
  'src/shared/wallet-approval',
  'src/shared/wallet-recovery',
  'src/tools/build-web.ts',
  'src/tools/frontend-source.ts',
  'src/tools/source-tar.ts',
  'src/tools/bounded-file.ts',
  'src/tools/frontend-vendor-source.ts',
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  '.nvmrc',
  'LICENSES.md',
  'LICENSE-GPL-3.0.txt',
  'docs/FRONTEND_SOURCES.md',
  'docs/VERIFIABLE_RELEASES.md',
  'vendor/libsodium-0.8.4/README.md',
];

async function collect(root: string, path: string): Promise<string[]> {
  const absolute = resolve(root, path);
  if (!absolute.startsWith(`${root}${sep}`))
    throw new Error('Source is outside the allowed root.');
  const info = await lstat(absolute);
  if (info.isSymbolicLink())
    throw new Error('Links are not public source files.');
  if (info.isFile()) return [relative(root, absolute)];
  if (!info.isDirectory()) throw new Error('Invalid source.');
  const entries = await readdir(absolute);
  if (entries.length > 256)
    throw new Error('Source directory exceeds the limit.');
  const files: string[] = [];
  for (const entry of entries.sort()) {
    files.push(...(await collect(root, `${path}/${entry}`)));
    if (files.length > maximumSourceFiles)
      throw new Error('Source count exceeds the limit.');
  }
  return files;
}

async function dependencySources(
  root: string,
  path: string,
  inputs: ReadonlySet<string>,
): Promise<string[]> {
  let preferred: string[];
  if (path === 'node_modules/@matrix-org/matrix-sdk-crypto-wasm')
    preferred = [
      'LICENSE',
      'README.md',
      'package.json',
      'index.d.ts',
      'pkg/matrix_sdk_crypto_wasm.d.ts',
    ];
  else if (path === 'node_modules/ethers')
    preferred = [
      'src.ts',
      'LICENSE.md',
      'README.md',
      'package.json',
      'rollup.config.mjs',
    ];
  else if (/\/@noble\/(?:curves|hashes)$/u.test(path))
    preferred = ['src', 'LICENSE', 'README.md', 'package.json'];
  else if (path === 'node_modules/qr')
    preferred = ['src', 'LICENSE', 'LICENSE-MIT', 'README.md', 'package.json'];
  else if (
    path === 'node_modules/libsodium' ||
    path === 'node_modules/libsodium-wrappers'
  )
    preferred = ['dist/modules-esm', 'LICENSE', 'README.md', 'package.json'];
  else return collect(root, path);
  // Preserve preferred sources, metadata/licenses and exact incorporated JS;
  // Omit duplicate distribution builds while preserving the complete inputs.
  const files: string[] = [];
  for (const source of preferred)
    files.push(...(await collect(root, `${path}/${source}`)));
  files.push(
    ...[...inputs].filter(
      (input) =>
        input.startsWith(`${path}/`) &&
        !input.slice(path.length + 1).startsWith('node_modules/'),
    ),
  );
  return files;
}
export async function frontendSource(
  root: string,
  inputs: ReadonlySet<string>,
): Promise<Uint8Array> {
  root = resolve(root);
  const dependencies = new Set<string>();
  for (const input of inputs) {
    const dependency = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//u.exec(input);
    if (dependency?.[1]) dependencies.add(dependency[1]);
  }
  const files: string[] = [];
  for (const path of [...authored, ...dependencies].sort())
    files.push(...(await dependencySources(root, path, inputs)));
  const included = new Set(files);
  verifyInputs(root, inputs, included);
  if (included.size > maximumSourceFiles)
    throw new Error('Source count exceeds the limit.');
  // File contents only: no machine-specific archive metadata.
  const stdout = await sourceTar(root, included);
  const archive = gzipSync(stdout, { level: 9 });
  // RFC 1952: OS=255 is portable. Node otherwise writes the build host's OS.
  archive[9] = 255;
  return archive;
}
function verifyInputs(
  root: string,
  inputs: ReadonlySet<string>,
  included: ReadonlySet<string>,
): void {
  for (const input of inputs) {
    const path = relative(root, resolve(root, input));
    if (
      (path.startsWith('src/client/') ||
        path.startsWith('src/shared/') ||
        path.startsWith('node_modules/')) &&
      !included.has(path)
    )
      throw new Error('Embedded source is missing from the package: ' + path);
  }
}
