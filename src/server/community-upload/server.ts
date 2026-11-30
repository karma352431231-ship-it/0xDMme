import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { isCommunityMediaPath } from '../../shared/community-media/transfer.ts';
import {
  AccountService,
  createAccountHandler,
  sendAccountJson,
} from '../account/index.ts';
import { CommunityUploadCapacity } from './upload-capacity.ts';
import { CommunityMediaService } from '../community-media/index.ts';
import { CommunityService } from '../communities/index.ts';
import type { CommunityUploadDatabase } from '../database/index.ts';
import { createWebServer } from '../web-host/index.ts';

export const communityUploadSocket = '/run/0xdmme-community-upload/http.sock';

export async function createCommunityUploadServer(options: {
  database: CommunityUploadDatabase;
  origin: string;
  directory: string;
  environment: Readonly<Record<string, string | undefined>>;
  ownerLost: () => void;
}) {
  const { database, directory, origin } = options;
  const media = new CommunityMediaService({
    directory,
    store: database.media,
    environment: options.environment,
  });
  const release = await database.claimMediaOwner(options.ownerLost);
  try {
    await media.initialize();
  } catch (error: unknown) {
    release();
    throw error;
  }
  const account = createAccountHandler({
    origin,
    trustUnixProxy: true,
    service: new AccountService({ store: database.authentication, origin }),
    communities: new CommunityService(
      database.communities,
      database.devices,
      null,
      { media },
    ),
  });
  const capacity = new CommunityUploadCapacity();
  const host = createWebServer({
    origin,
    assets: new Map(),
    database,
    objects: {
      healthy: () =>
        access(
          resolve(directory, 'community-media'),
          constants.R_OK | constants.W_OK,
        ).then(
          () => true,
          () => false,
        ),
    },
    account: {
      close: account.close,
      handle: (request, response) =>
        receiveUpload({ request, response, account, capacity }),
    },
  });
  let closing: Promise<void> | undefined;
  return {
    server: host.server,
    close() {
      closing ??= close();
      return closing;
    },
  };

  async function close(): Promise<void> {
    try {
      await host.close();
    } finally {
      await capacity.settled();
      try {
        await media.close();
      } finally {
        release();
      }
    }
  }
}

async function receiveUpload(input: {
  request: IncomingMessage;
  response: ServerResponse;
  account: ReturnType<typeof createAccountHandler>;
  capacity: CommunityUploadCapacity;
}): Promise<void> {
  const { request, response, account, capacity } = input;
  if (!isCommunityMediaPath(request.url)) {
    response.writeHead(404).end();
    return;
  }
  if (request.method !== 'POST') {
    response.setHeader('Allow', 'POST');
    response.writeHead(405).end();
    return;
  }
  const work = capacity.admit(() => account.handle(request, response));
  if (!work) {
    response.setHeader('Connection', 'close');
    sendAccountJson(response, 429, { error: 'Transfers busy. Resume later.' });
    return;
  }
  await work;
}
