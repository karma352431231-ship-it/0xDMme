import * as pilot from '../../../vendor/openmls-0.10.0-rc.2/openmls-pilot.js';

export async function OPENMLS_WORKER_BINDINGS() {
  await pilot.default({ module_or_path: '/openmls-pilot.wasm' });
  return pilot;
}
