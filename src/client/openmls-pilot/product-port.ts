import {
  pilotPath,
  pilotLargePath,
  pilotBodyLimit,
} from '../../shared/openmls-pilot/index.ts';
import type { AccountSession } from '../../shared/account/index.ts';
import { fetchApi, readApiJson } from '../api-response/index.ts';
import type { OpenMlsBindings } from './bindings.ts';
import type { ConversationPort } from './conversation-authority.ts';
import { withLegacyArchive } from './archive-formats.ts';

declare const OPENMLS_RECOVERY_TEST: boolean;

export async function operatePilot(
  session: Pick<AccountSession, 'csrf'>,
  payload: Record<string, unknown> | string,
  signal: AbortSignal,
): Promise<unknown> {
  const wire = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const path = wire.length > pilotBodyLimit ? pilotLargePath : pilotPath;
  const response = await fetchApi('openmls-recovery', path, {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    headers: {
      'Content-Type': 'application/json',
      'X-Hash-Talk-CSRF': session.csrf,
    },
    body: wire,
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  });
  return readApiJson(response, 'openmls-recovery');
}

export type PilotBindingLoader = (
  name: 'openmls-pilot' | 'openmls-legacy',
) => Promise<OpenMlsBindings>;
async function loadBindings(
  name: 'openmls-pilot' | 'openmls-legacy',
): Promise<OpenMlsBindings> {
  // Use package-root paths when the installed WebView restores its document.
  const source = `/${name}.js`;
  const module = (await import(source)) as OpenMlsBindings & {
    default(input: { module_or_path: string }): Promise<unknown>;
  };
  await module.default({ module_or_path: `/${name}.wasm` });
  return module;
}

/** Opens the same installed test protocol for both the foreground and background clients. */
export function installedPilotPort(
  load: PilotBindingLoader = loadBindings,
): ConversationPort | undefined {
  if (typeof OPENMLS_RECOVERY_TEST === 'undefined' || !OPENMLS_RECOVERY_TEST)
    return;
  let bindings: Promise<OpenMlsBindings> | undefined;
  const runtime = () =>
    (bindings ??= load('openmls-pilot')
      .then((loaded) => withLegacyArchive(loaded, () => load('openmls-legacy')))
      .catch((error: unknown) => {
        bindings = undefined;
        throw error;
      }));
  const port: ConversationPort = {
    runtime,
    request: (authority, payload, signal) =>
      operatePilot(authority.session, payload, signal),
    publish: (authority, wire, signal) =>
      operatePilot(authority.session, wire, signal),
  };
  return port;
}
