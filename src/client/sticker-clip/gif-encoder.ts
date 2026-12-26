/**
 * Writes a small animated GIF, for pictures with transparent areas (an MP4
 * has none) and for devices without a video encoder. Every frame is complete,
 * with its own colors; index 0 is the transparent one.
 */
interface Palette {
  colors: Uint8Array;
  indexes: Uint8Array;
}
const maximumColors = 255;

function u16(value: number): number[] {
  return [value & 255, (value >> 8) & 255];
}

export class GifEncoder {
  private readonly width: number;
  private readonly height: number;
  private readonly parts: Uint8Array[] = [];
  private total = 0;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.push([
      ...[...'GIF89a'].map((letter) => letter.charCodeAt(0)),
      ...u16(width),
      ...u16(height),
      // No shared colors; then "repeat for ever".
      ...[0, 0, 0, 0x21, 0xff, 11],
      ...[...'NETSCAPE2.0'].map((letter) => letter.charCodeAt(0)),
      ...[3, 1, 0, 0, 0],
    ]);
  }
  /** Bytes written so far. */
  get length(): number {
    return this.total;
  }
  private push(part: number[] | Uint8Array): void {
    const bytes = part instanceof Uint8Array ? part : new Uint8Array(part);
    this.parts.push(bytes);
    this.total += bytes.length;
  }
  /** Adds one RGBA frame shown for `duration` milliseconds. */
  add(pixels: Uint8ClampedArray, duration: number): void {
    const { colors, indexes } = palette(pixels);
    this.push([
      // Clear before the next frame, transparent index 0.
      ...[0x21, 0xf9, 4, (2 << 2) | 1],
      ...u16(Math.max(2, Math.round(duration / 10))),
      ...[0, 0, 0x2c, 0, 0, 0, 0],
      ...u16(this.width),
      ...u16(this.height),
      0x87,
    ]);
    this.push(colors);
    this.push(pack(indexes));
  }
  finish(): Uint8Array<ArrayBuffer> {
    this.push([0x3b]);
    const result = new Uint8Array(this.total);
    let at = 0;
    for (const part of this.parts) {
      result.set(part, at);
      at += part.length;
    }
    return result;
  }
}

/** At most 255 colors: near ones are merged until they fit. */
function palette(pixels: Uint8ClampedArray): Palette {
  for (let shift = 0; shift < 8; shift++) {
    const found = grouped(pixels, shift);
    if (found) return found;
  }
  throw new Error('This GIF cannot become a sticker.');
}
function grouped(pixels: Uint8ClampedArray, shift: number): Palette | null {
  const known = new Map<number, number>(),
    indexes = new Uint8Array(pixels.length / 4),
    sums = new Float64Array(256 * 4);
  for (let at = 0; at < indexes.length; at++) {
    const from = at * 4;
    if (pixels[from + 3]! < 128) continue;
    const red = pixels[from]!,
      green = pixels[from + 1]!,
      blue = pixels[from + 2]!,
      key = ((red >> shift) << 16) | ((green >> shift) << 8) | (blue >> shift);
    let index = known.get(key);
    if (index === undefined) {
      if (known.size >= maximumColors) return null;
      index = known.size + 1;
      known.set(key, index);
    }
    indexes[at] = index;
    sums[index * 4] = sums[index * 4]! + red;
    sums[index * 4 + 1] = sums[index * 4 + 1]! + green;
    sums[index * 4 + 2] = sums[index * 4 + 2]! + blue;
    sums[index * 4 + 3] = sums[index * 4 + 3]! + 1;
  }
  const colors = new Uint8Array(256 * 3);
  for (let index = 1; index <= known.size; index++)
    for (let part = 0; part < 3; part++)
      colors[index * 3 + part] = Math.round(
        sums[index * 4 + part]! / sums[index * 4 + 3]!,
      );
  return { colors, indexes };
}

/** GIF's LZW with 8-bit indexes, already split into data blocks. */
function pack(indexes: Uint8Array): Uint8Array {
  const clear = 256,
    codes = new Uint16Array(4096 * 256),
    used: number[] = [],
    output: number[] = [];
  let width = 9,
    next = clear + 2,
    held = 0,
    bits = 0;
  const write = (code: number): void => {
    held |= code << bits;
    bits += width;
    while (bits >= 8) {
      output.push(held & 255);
      held >>>= 8;
      bits -= 8;
    }
  };
  write(clear);
  let prefix = indexes[0]!;
  for (let at = 1; at < indexes.length; at++) {
    const key = (prefix << 8) | indexes[at]!,
      code = codes[key]!;
    if (code) {
      prefix = code;
      continue;
    }
    write(prefix);
    if (next < 4096) {
      codes[key] = next;
      used.push(key);
      if (next++ === 1 << width) width++;
    } else {
      write(clear);
      for (const entry of used) codes[entry] = 0;
      used.length = 0;
      width = 9;
      next = clear + 2;
    }
    prefix = indexes[at]!;
  }
  write(prefix);
  // The reader also counts this last code before it reads the end.
  if (next === 1 << width && width < 12) width++;
  write(clear + 1);
  if (bits) output.push(held & 255);
  return blocks(output);
}
function blocks(data: readonly number[]): Uint8Array {
  const result = new Uint8Array(data.length + Math.ceil(data.length / 255) + 2);
  result[0] = 8;
  let to = 1;
  for (let at = 0; at < data.length; at += 255) {
    const size = Math.min(255, data.length - at);
    result[to++] = size;
    for (let index = 0; index < size; index++) result[to++] = data[at + index]!;
  }
  return result;
}
