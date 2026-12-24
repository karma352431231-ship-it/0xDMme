import { AccountError } from '../account/index.ts';
import { fingerprint } from '../devices/index.ts';

export const offeredPackageLimit = 8;
export const retainedPackageLimit = 32;

export function packageHashes(input: unknown, limit: number): string[] {
  if (!Array.isArray(input) || input.length > limit)
    throw new AccountError(400, 'Invalid experimental KeyPackage list.');
  const hashes = input.map(fingerprint);
  if (new Set(hashes).size !== hashes.length)
    throw new AccountError(400, 'Duplicate experimental KeyPackage hash.');
  return hashes;
}
