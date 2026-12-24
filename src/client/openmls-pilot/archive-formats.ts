import {
  draft08PilotSuite,
  pilotSuite,
} from '../../shared/openmls-pilot/index.ts';
import type { PilotSuite } from '../../shared/openmls-pilot/index.ts';
import type { ArchiveBindings, OpenMlsBindings } from './bindings.ts';

export function runtimeSuite(runtime: OpenMlsBindings): PilotSuite {
  const codePoint = runtime.wire_suite?.() ?? 0x0052;
  if (codePoint === 0x0052) return pilotSuite;
  if (codePoint === 0x0020) return draft08PilotSuite;
  throw new Error('Experimental WASM suite is unsupported.');
}

export async function archiveReader(
  runtime: OpenMlsBindings,
  suite: PilotSuite,
): Promise<ArchiveBindings> {
  if (runtimeSuite(runtime) === suite) return runtime;
  if (suite === pilotSuite && runtime.legacyArchive)
    return runtime.legacyArchive();
  throw new Error('Experimental archive format is unavailable.');
}

export function requireRuntimeSuite(
  runtime: OpenMlsBindings,
  suite: PilotSuite,
): void {
  if (runtimeSuite(runtime) !== suite)
    throw new Error('Experimental write requires the matching WASM suite.');
}

export function withLegacyArchive(
  runtime: OpenMlsBindings,
  loadLegacy: () => Promise<OpenMlsBindings>,
): OpenMlsBindings {
  requireRuntimeSuite(runtime, draft08PilotSuite);
  let legacy: Promise<ArchiveBindings> | undefined;
  return {
    ...runtime,
    legacyArchive: () =>
      (legacy ??= loadLegacy()
        .then((reader) => {
          requireRuntimeSuite(reader, pilotSuite);
          return reader;
        })
        .catch((error: unknown) => {
          legacy = undefined;
          throw error;
        })),
  };
}
