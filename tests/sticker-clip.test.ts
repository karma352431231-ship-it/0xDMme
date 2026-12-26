import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GifDecoder } from '../src/client/sticker-clip/gif-decoder.ts';
import { GifEncoder } from '../src/client/sticker-clip/gif-encoder.ts';
import { writeMp4 } from '../src/client/sticker-clip/mp4-writer.ts';
import { stickerFileFromBytes } from '../src/shared/public-stickers/index.ts';

const width = 90,
  height = 70;
/** Noise in up to 200 colors with a transparent corner: many LZW codes. */
function picture(seed: number): Uint8ClampedArray {
  const pixels = new Uint8ClampedArray(width * height * 4);
  let value = seed;
  for (let at = 0; at < width * height; at++) {
    value = (value * 1103515245 + 12345) & 0x7fffffff;
    if (at % width < 20 && at < width * 20) continue;
    const color = (value >> 8) % 200;
    pixels.set([color, 255 - color, (color * 7) & 255, 255], at * 4);
  }
  return pixels;
}

await test('a written GIF reads back with its pixels, times and transparency', () => {
  const pictures = [picture(1), picture(2), picture(3)];
  const encoder = new GifEncoder(width, height);
  pictures.forEach((pixels, index) => encoder.add(pixels, 50 + index * 10));
  const file = stickerFileFromBytes(encoder.finish(), 'image/gif');
  assert.deepEqual([file.width, file.height], [width, height]);
  const read = [...new GifDecoder(file.bytes).frames()].map((frame) => ({
    ...frame,
    pixels: frame.pixels.slice(),
  }));
  assert.deepEqual(
    read.map((frame) => frame.duration),
    [50, 60, 70],
  );
  assert.ok(read.every((frame) => !frame.opaque));
  // The generator restores the background only when it goes on, so each
  // frame was copied while it was the one on screen.
  let index = 0;
  for (const frame of new GifDecoder(file.bytes).frames())
    assert.deepEqual(frame.pixels, pictures[index++]);
});

await test('broken GIF data is refused instead of read past its end', () => {
  const encoder = new GifEncoder(width, height);
  encoder.add(picture(4), 100);
  const bytes = encoder.finish();
  // Nothing of the picture is left, or its data stops in the middle.
  assert.equal([...new GifDecoder(bytes.subarray(0, 32)).frames()].length, 0);
  for (const cut of [5, 45, 700, 900])
    assert.throws(() => [...new GifDecoder(bytes.subarray(0, cut)).frames()]);
});

await test('encoded frames become the plain MP4 a sticker accepts', () => {
  const sample = (key: boolean, size: number, duration: number) => ({
    key,
    duration,
    bytes: new Uint8Array(size).fill(7),
  });
  const clip = (last: number) =>
    writeMp4({
      width: 480,
      height: 270,
      configuration: new Uint8Array([1, 66, 224, 30]),
      samples: [
        sample(true, 900, 42),
        sample(false, 80, 41),
        sample(false, 70, last),
      ],
    });
  const bytes = clip(9917),
    file = stickerFileFromBytes(bytes, 'video/mp4');
  assert.deepEqual([file.width, file.height], [480, 270]);
  // The written offset points at the first frame.
  const text = new TextDecoder('latin1').decode(bytes),
    offsetAt = text.indexOf('stco') + 12;
  assert.equal(
    new DataView(bytes.buffer).getUint32(offsetAt),
    text.indexOf('mdat') + 4,
  );
  assert.throws(() => stickerFileFromBytes(clip(9918), 'video/mp4'));
});
