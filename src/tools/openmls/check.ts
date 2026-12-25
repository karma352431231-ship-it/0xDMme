/** Checks the vendored library files and the license of every Rust package. */
import { checkOpenMlsLicenses } from './licenses.ts';

const counts = await checkOpenMlsLicenses(
  new URL('../../../', import.meta.url),
);
process.stdout.write(
  `Reviewed Rust licenses: ${JSON.stringify(Object.fromEntries(counts))}\n`,
);
