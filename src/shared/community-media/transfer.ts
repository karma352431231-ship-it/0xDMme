export const communityMediaBatchOperation = 'media-parts';
export const communityMediaBatchPolicyOperation = 'media-parts-policy';
const communityAccountPath = '/api/account/communities/';
export const communityMediaBatchPath = `${communityAccountPath}${communityMediaBatchOperation}`;
export const communityMediaBatchParts = 4;
// Allow four encoded 256 KiB parts and the signed request envelope.
export const communityMediaBatchBodyBytes = 1_440_000;

const mediaPaths = new Set(
  [
    'media-reserve',
    'media-part',
    communityMediaBatchOperation,
    communityMediaBatchPolicyOperation,
    'media-finish',
    'media-status',
    'media-pending',
    'media-cancel',
    'media-get',
  ].map((operation) => `${communityAccountPath}${operation}`),
);

export function isCommunityMediaPath(path: string | undefined): boolean {
  return path !== undefined && mediaPaths.has(path);
}
