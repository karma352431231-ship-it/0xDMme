import { reserveOperationMemory } from '../memory-admission/index.ts';
import { AccountError, object } from '../../shared/account/index.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AccountSession } from '../../shared/account/index.ts';
import {
  pilotBodyLimit,
  pilotPath,
  pilotLargeBodyLimit,
  pilotLargePath,
} from '../../shared/openmls-pilot/index.ts';
import type { AccountHttpCookies } from './http-cookies.ts';
import { readAccountBody } from './http-body.ts';
import { sendAccountJson } from './http-response.ts';
import type { AccountService } from './service.ts';

export type OpenMlsPilotOperation = (
  session: AccountSession,
  input: unknown,
) => Promise<unknown>;

export function createOpenMlsPilotHttp({
  service,
  cookies,
  operate,
}: {
  service: AccountService;
  cookies: AccountHttpCookies;
  operate: OpenMlsPilotOperation | undefined;
}) {
  return async (
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<boolean> => {
    if (!operate || ![pilotPath, pilotLargePath].includes(request.url ?? ''))
      return false;
    const token = cookies.read(request, 'session');
    await service.authorize(token, request.headers['x-hash-talk-csrf']);
    const session = await service.session(token);
    await runPilotRequest(request, response, session, operate);
    return true;
  };
}

// Each page has a bounded encrypted body budget. Reserve headroom for
// database results and JSON serialization as well.
const largeResponseOperations = new Set([
  'protected-thread',
  'protected-delivery',
  'handle-protected-thread',
  'handle-protected-delivery',
]);

async function runPilotRequest(
  request: IncomingMessage,
  response: ServerResponse,
  session: AccountSession,
  operate: OpenMlsPilotOperation,
) {
  const large = request.url === pilotLargePath;
  let releaseRead: (() => void) | undefined;
  const release = large
    ? reserveOperationMemory(pilotLargeBodyLimit * 5)
    : undefined;
  if (large && !release)
    throw new AccountError(
      503,
      'Protected content processing is busy. Resume later.',
    );
  try {
    const input = await readAccountBody(
      request,
      large ? pilotLargeBodyLimit : pilotBodyLimit,
    );
    releaseRead = admitPilotOperation(input, large);
    sendAccountJson(response, 200, await operate(session, input));
  } finally {
    releaseRead?.();
    release?.();
  }
}

function admitPilotOperation(
  input: unknown,
  large: boolean,
): (() => void) | undefined {
  const operation = String(object(input)['operation']);
  if (
    large &&
    !['publish-protected', 'handle-protected-publish'].includes(operation)
  )
    throw new AccountError(400, 'Protected content operation unavailable.');
  if (!largeResponseOperations.has(operation)) return;
  const release = reserveOperationMemory(48 * 1024 * 1024);
  if (!release)
    throw new AccountError(
      503,
      'Protected history processing is busy. Resume later.',
    );
  return release;
}
