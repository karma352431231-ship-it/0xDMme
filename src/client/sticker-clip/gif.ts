import {
  publicStickerBytes,
  stickerFileFromBytes,
} from '../../shared/public-stickers/index.ts';
import type { PublicStickerFile } from '../../shared/public-stickers/index.ts';
import { canEncodeClip, clipFrameRate, encodeWithin } from './encoder.ts';
import type { ClipEncoder } from './encoder.ts';
import { GifDecoder } from './gif-decoder.ts';
import { GifEncoder } from './gif-encoder.ts';

/** The largest GIF read for shrinking, and the longest part kept. */
export const gifSourceBytes = 50_000_000;
const longestMs = 10_000;
const clipSide = 480;
// A GIF may show 24 million pixels in all (`gif-inspection`).
const gifPixels = 24_000_000;
const gifSides = [480, 384, 288, 224, 160, 112];

interface Shown {
  pixels: Uint8ClampedArray<ArrayBuffer>;
  opaque: boolean;
  at: number;
  duration: number;
}
class SeeThrough extends Error {}

/** The first ten seconds at up to `rate` pictures a second; pauses so the
 * screen keeps answering. */
async function* shown(
  decoder: GifDecoder,
  rate: number,
): AsyncGenerator<Shown> {
  let at = 0,
    due = 0,
    rested = performance.now();
  for (const frame of decoder.frames()) {
    const duration = Math.min(frame.duration, longestMs - at);
    // Shown when this frame is still on screen at the next due moment.
    if (at + duration > due) {
      yield { pixels: frame.pixels, opaque: frame.opaque, at, duration };
      due = Math.max(due + 1000 / rate, at);
    }
    at += duration;
    if (at >= longestMs) return;
    if (performance.now() - rested > 30) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      rested = performance.now();
    }
  }
}
function fitted(
  decoder: GifDecoder,
  side: number,
): { width: number; height: number } {
  const scale = Math.min(1, side / Math.max(decoder.width, decoder.height));
  return {
    width: Math.max(1, Math.round(decoder.width * scale)),
    height: Math.max(1, Math.round(decoder.height * scale)),
  };
}
/** H.264 pictures have even sides. */
function even(value: number): number {
  return Math.max(2, Math.round(value / 2) * 2);
}
interface Length {
  milliseconds: number;
  frames: number;
  /** Whether the GIF goes on after the part that is kept. */
  cut: boolean;
}
/** Length of the part that is kept, and how many pictures it has. */
function measure(bytes: Uint8Array): Length {
  let milliseconds = 0,
    frames = 0;
  for (const frame of new GifDecoder(bytes).frames()) {
    milliseconds += frame.duration;
    frames++;
    if (milliseconds > longestMs) break;
  }
  if (!frames) throw new Error('This GIF cannot become a sticker.');
  return {
    milliseconds: Math.min(milliseconds, longestMs),
    frames,
    cut: milliseconds > longestMs,
  };
}

async function asClip(
  bytes: Uint8Array,
  milliseconds: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const first = new GifDecoder(bytes),
    size = fitted(first, clipSide),
    width = even(size.width),
    height = even(size.height);
  const source = canvas(first.width, first.height),
    target = canvas(width, height);
  target.context.imageSmoothingQuality = 'high';
  const render = async (encoder: ClipEncoder): Promise<number> => {
    for await (const frame of shown(new GifDecoder(bytes), clipFrameRate)) {
      if (!frame.opaque) throw new SeeThrough();
      source.context.putImageData(
        new ImageData(frame.pixels, first.width, first.height),
        0,
        0,
      );
      target.context.drawImage(source.node, 0, 0, width, height);
      encoder.add(target.node, frame.at);
      await encoder.ready();
    }
    return milliseconds;
  };
  return encodeWithin(
    { width, height, seconds: milliseconds / 1000, limit: publicStickerBytes },
    render,
  );
}
function canvas(width: number, height: number) {
  const node = document.createElement('canvas');
  node.width = width;
  node.height = height;
  const context = node.getContext('2d');
  if (!context) throw new Error('Could not prepare the sticker.');
  return { node, context };
}

/** Nearest pixels keep the flat colors and hard edges of a sticker. */
function resize(
  pixels: Uint8ClampedArray,
  from: { width: number; height: number },
  to: { width: number; height: number },
): Uint8ClampedArray {
  const source = new Uint32Array(pixels.buffer),
    result = new Uint32Array(to.width * to.height);
  for (let y = 0; y < to.height; y++) {
    const row = Math.floor(((y + 0.5) * from.height) / to.height) * from.width;
    for (let x = 0; x < to.width; x++)
      result[y * to.width + x] =
        source[row + Math.floor(((x + 0.5) * from.width) / to.width)]!;
  }
  return new Uint8ClampedArray(result.buffer);
}
/** One try at a size; null as soon as it is clearly over 1 MB. */
async function smaller(
  bytes: Uint8Array,
  size: { width: number; height: number },
  rate: number,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const decoder = new GifDecoder(bytes),
    encoder = new GifEncoder(size.width, size.height);
  let held: { pixels: Uint8ClampedArray; at: number } | null = null,
    end = 0;
  // A picture stays until the next one shown, which adds the skipped time.
  for await (const frame of shown(decoder, rate)) {
    if (held) encoder.add(held.pixels, frame.at - held.at);
    if (encoder.length > publicStickerBytes) return null;
    held = { pixels: resize(frame.pixels, decoder, size), at: frame.at };
    end = frame.at + frame.duration;
  }
  if (!held) throw new Error('This GIF cannot become a sticker.');
  encoder.add(held.pixels, end - held.at);
  const result = encoder.finish();
  return result.length <= publicStickerBytes ? result : null;
}
async function asGif(
  bytes: Uint8Array,
  source: { milliseconds: number; frames: number },
): Promise<Uint8Array<ArrayBuffer>> {
  const decoder = new GifDecoder(bytes),
    longest = Math.max(decoder.width, decoder.height);
  for (const side of gifSides) {
    if (side > longest && side !== gifSides.at(-1)) continue;
    const size = fitted(decoder, side);
    for (const rate of [15, 10]) {
      const count = Math.min(
        source.frames,
        Math.ceil((source.milliseconds / 1000) * rate) + 1,
      );
      if (count * size.width * size.height > gifPixels) continue;
      const result = await smaller(bytes, size, rate);
      if (result) return result;
    }
  }
  throw new Error('This GIF is too detailed for a sticker.');
}

/** The GIF as an MP4 sticker; null when it is transparent or the device or
 * its encoder cannot make one. */
async function clipOf(
  bytes: Uint8Array<ArrayBuffer>,
  source: Length,
): Promise<PublicStickerFile | null> {
  const size = { width: clipSide, height: clipSide, bitrate: 1e6 };
  if (!(await canEncodeClip(size))) return null;
  try {
    return stickerFileFromBytes(
      await asClip(bytes, source.milliseconds),
      'video/mp4',
    );
  } catch {
    return null;
  }
}

/**
 * A GIF that already fits becomes an MP4 when that is lighter and nothing is
 * lost: transparent and longer GIFs stay as they are (owner, 26/12/2026).
 */
export async function lighterGif(
  gif: PublicStickerFile,
): Promise<PublicStickerFile> {
  const source = measure(gif.bytes);
  if (source.cut) return gif;
  const clip = await clipOf(gif.bytes, source);
  return clip && clip.bytes.length < gif.bytes.length ? clip : gif;
}

/**
 * Makes a large GIF fit a sticker, on this device: up to 480 px and its first
 * ten seconds. It becomes a short MP4, which keeps far more detail in 1 MB,
 * or a smaller GIF when parts of it are transparent.
 */
export async function shrinkGif(
  bytes: Uint8Array<ArrayBuffer>,
): Promise<PublicStickerFile> {
  if (bytes.length > gifSourceBytes)
    throw new Error('Choose a GIF up to 50 MB.');
  const source = measure(bytes);
  return (
    (await clipOf(bytes, source)) ??
    stickerFileFromBytes(await asGif(bytes, source), 'image/gif')
  );
}
