import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { basename } from 'node:path';
import { communityMediaLimits } from '../../shared/community-media/index.ts';
import {
  imageShape,
  metadataFree,
} from '../../shared/image-inspection/index.ts';
import { reserveOperationMemory } from '../memory-admission/index.ts';

export type PhotoFormat = 'png_pipe' | 'jpeg_pipe';

/** Only bounded static images may use the protected slot, even for probes. */
export async function photoCommandFormat(
  source: string,
  output: string | undefined,
): Promise<PhotoFormat | null> {
  if (
    basename(source) !== 'source' ||
    (output && basename(output) !== 'thumbnail')
  )
    return null;
  try {
    const file = await open(
      source,
      constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      return await readPhotoFormat(file);
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}

async function readPhotoFormat(file: FileHandle): Promise<PhotoFormat | null> {
  const stat = await file.stat();
  if (!stat.isFile() || stat.nlink !== 1) return null;
  if (stat.size < 24 || stat.size > communityMediaLimits.photo.source)
    return null;
  const release = reserveOperationMemory(stat.size);
  if (!release) return null;
  try {
    const bytes = Buffer.alloc(stat.size);
    if ((await file.read(bytes)).bytesRead !== bytes.length) return null;
    return staticPhotoFormat(bytes);
  } finally {
    release();
  }
}

function staticPhotoFormat(bytes: Buffer): PhotoFormat | null {
  const shape = imageShape(bytes, 4_194_304);
  if (
    Math.max(shape.width, shape.height) > 2048 ||
    !metadataFree(bytes, shape.type)
  )
    return null;
  if (shape.type === 'image/png') return 'png_pipe';
  return shape.type === 'image/jpeg' ? 'jpeg_pipe' : null;
}
