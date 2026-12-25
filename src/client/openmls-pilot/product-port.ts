import {
  pilotPath,
  pilotLargePath,
  pilotBodyLimit,
} from '../../shared/openmls-pilot/index.ts';
import type { AccountSession } from '../../shared/account/index.ts';
import { fetchApi, readApiJson } from '../api-response/index.ts';
import type { OpenMlsBindings } from './bindings.ts';
import type { ConversationPort } from './conversation-authority.ts';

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

export type PilotBindingLoader = () => Promise<OpenMlsBindings>;
async function loadBindings(): Promise<OpenMlsBindings> {
  // Use package-root paths when the installed WebView restores its document.
  const source = '/openmls-pilot.js';
  const module = (await import(source)) as OpenMlsBindings & {
    default(input: { module_or_path: string }): Promise<unknown>;
  };
  await module.default({ module_or_path: '/openmls-pilot.wasm' });
  return module;
}

/** A cached library from another version must not write in this format. */
function requirePilotSuite(runtime: OpenMlsBindings): OpenMlsBindings {
  if (runtime.wire_suite() !== 0x0020)
    throw new Error('The message protection library is incompatible.');
  return runtime;
}

/** Opens the installed protocol for the foreground and background clients,
 * only when the server accepts protected messages from this account. */
export function installedPilotPort(
  active: boolean,
  load: PilotBindingLoader = loadBindings,
): ConversationPort | undefined {
  if (typeof OPENMLS_RECOVERY_TEST === 'undefined' || !OPENMLS_RECOVERY_TEST)
    return;
  if (!active) return;
  let bindings: Promise<OpenMlsBindings> | undefined;
  const runtime = () =>
    (bindings ??= load()
      .then(requirePilotSuite)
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
