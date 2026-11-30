import { chmod } from 'node:fs/promises';
import { CommunityUploadDatabase } from '../database/index.ts';
import { readPoseModerationConfiguration } from '../public-moderation/index.ts';
import { createRuntimeContentCapacity } from '../storage-capacity/index.ts';
import { readWebConfiguration } from '../web-configuration/index.ts';
import {
  communityUploadSocket,
  createCommunityUploadServer,
} from './server.ts';

let database: CommunityUploadDatabase | undefined;
let upload: Awaited<ReturnType<typeof createCommunityUploadServer>> | undefined;

async function shutdown() {
  try {
    await upload?.close();
  } finally {
    await database?.close();
  }
}

let stopping = false;
function stop(): void {
  if (stopping) return;
  stopping = true;
  const deadline = setTimeout(() => process.exit(1), 12_000);
  deadline.unref();
  void shutdown()
    .catch(() => {
      process.exitCode = 1;
      process.stderr.write('Community upload shutdown failed.\n');
    })
    .finally(() => clearTimeout(deadline));
}

try {
  const config = readWebConfiguration(process.env);
  if (
    !config.isolatedCommunityUploads ||
    !process.env['HASH_TALK_MEDIA_SOCKET']
  )
    throw new Error(
      'Dedicated upload and processor configuration is required.',
    );
  const moderation = await readPoseModerationConfiguration(process.env);
  database = new CommunityUploadDatabase(
    config.databaseUrl,
    await createRuntimeContentCapacity(config.contentCapacity),
    moderation?.acceptedModels ?? [],
  );
  if (!(await database.healthy()))
    throw new Error('Upload database unavailable.');
  upload = await createCommunityUploadServer({
    database,
    origin: config.origin,
    directory: config.objectDirectory,
    environment: process.env,
    ownerLost: () => process.exit(1),
  });
  const server = upload.server;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(communityUploadSocket, () => {
      server.off('error', reject);
      resolve();
    });
  });
  server.on('error', () => {
    process.exitCode = 1;
    stop();
  });
  await chmod(communityUploadSocket, 0o666);
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
} catch {
  await shutdown().catch(() => {});
  process.exitCode = 1;
  process.stderr.write('Dedicated community upload service did not start.\n');
}
