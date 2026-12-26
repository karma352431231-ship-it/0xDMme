import { unpackGif } from './gif-lzw.ts';

/**
 * Reads an animated GIF into complete frames, so a large one can be made
 * smaller on this device (26/12/2026). Browsers draw only the first frame of
 * a GIF on a canvas, and not all of them expose the others.
 */
export interface GifFrame {
  /** The whole picture so far, RGBA. Reused: read it before the next frame. */
  pixels: Uint8ClampedArray<ArrayBuffer>;
  /** Milliseconds on screen. */
  duration: number;
  /** Whether nothing shows through the picture. */
  opaque: boolean;
}
interface Control {
  duration: number;
  disposal: number;
  transparent: number;
}
interface Area {
  left: number;
  top: number;
  width: number;
  height: number;
}
const noControl: Control = { duration: 100, disposal: 0, transparent: -1 };
/** The largest picture held in memory while reading, in pixels. */
const maximumPixels = 4_200_000;

function fail(): never {
  throw new Error('This GIF cannot become a sticker.');
}

export class GifDecoder {
  readonly width: number;
  readonly height: number;
  private readonly bytes: Uint8Array;
  private readonly pixels: Uint8ClampedArray<ArrayBuffer>;
  private readonly colors: Uint8Array | null;
  private at: number;
  private control = noControl;
  private opaque = false;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    if (!/^GIF8[79]a$/u.test(String.fromCharCode(...bytes.subarray(0, 6))))
      fail();
    this.width = this.u16(6);
    this.height = this.u16(8);
    const size = this.width * this.height;
    if (!size || size > maximumPixels) fail();
    this.pixels = new Uint8ClampedArray(size * 4);
    this.at = 13;
    this.colors = this.table(bytes[10]!);
  }
  private u16(at: number): number {
    if (at + 2 > this.bytes.length) fail();
    return this.bytes[at]! | (this.bytes[at + 1]! << 8);
  }
  private table(flags: number): Uint8Array | null {
    if (!(flags & 128)) return null;
    const start = this.at;
    this.at += 3 * (2 << (flags & 7));
    if (this.at > this.bytes.length) fail();
    return this.bytes.subarray(start, this.at);
  }
  /** Joins the data blocks that start here and moves past them. */
  private data(): Uint8Array {
    const parts: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const size = this.bytes[this.at++];
      if (size === undefined || this.at + size > this.bytes.length) fail();
      if (!size) break;
      parts.push(this.bytes.subarray(this.at, this.at + size));
      this.at += size;
      total += size;
    }
    const joined = new Uint8Array(total);
    let at = 0;
    for (const part of parts) {
      joined.set(part, at);
      at += part.length;
    }
    return joined;
  }
  /** Every frame in order, each composed over the ones before it. */
  *frames(): Generator<GifFrame> {
    while (this.at < this.bytes.length) {
      const marker = this.bytes[this.at++];
      if (marker === 0x3b) return;
      if (marker === 0x21) this.extension();
      else if (marker === 0x2c) yield* this.image();
      else fail();
    }
  }
  private extension(): void {
    const label = this.bytes[this.at++],
      data = this.data();
    if (label !== 0xf9 || data.length < 4) return;
    const flags = data[0]!,
      hundredths = data[1]! | (data[2]! << 8);
    this.control = {
      // Browsers show delays under 20 ms as 100 ms.
      duration: hundredths < 2 ? 100 : hundredths * 10,
      disposal: (flags >> 2) & 7,
      transparent: flags & 1 ? data[3]! : -1,
    };
  }
  /** The part of the picture that the next frame draws. */
  private area(): Area {
    const area = {
      left: this.u16(this.at),
      top: this.u16(this.at + 2),
      width: this.u16(this.at + 4),
      height: this.u16(this.at + 6),
    };
    if (
      !area.width ||
      !area.height ||
      area.left + area.width > this.width ||
      area.top + area.height > this.height
    )
      fail();
    return area;
  }
  private indexes(area: Area, interlaced: boolean): Uint8Array {
    const minimum = this.bytes[this.at++] ?? fail();
    if (minimum < 2 || minimum > 8) fail();
    const indexes = unpackGif(this.data(), minimum, area.width * area.height);
    return interlaced ? straighten(indexes, area) : indexes;
  }
  private *image(): Generator<GifFrame> {
    const area = this.area(),
      flags = this.bytes[this.at + 8] ?? fail();
    this.at += 9;
    const colors = this.table(flags) ?? this.colors ?? fail(),
      indexes = this.indexes(area, (flags & 64) !== 0),
      control = this.control;
    this.control = noControl;
    const before = control.disposal === 3 ? this.pixels.slice() : null,
      opaqueBefore = this.opaque;
    this.draw(area, indexes, {
      colors,
      transparent: control.transparent,
    });
    this.opaque ||= this.covered();
    yield {
      pixels: this.pixels,
      duration: control.duration,
      opaque: this.opaque,
    };
    if (before) {
      this.pixels.set(before);
      this.opaque = opaqueBefore;
    } else if (control.disposal === 2) this.clear(area);
  }
  private draw(
    area: Area,
    indexes: Uint8Array,
    look: { colors: Uint8Array; transparent: number },
  ): void {
    const { colors, transparent } = look;
    for (let y = 0; y < area.height; y++) {
      let to = ((area.top + y) * this.width + area.left) * 4;
      for (let x = 0; x < area.width; x++, to += 4) {
        const index = indexes[y * area.width + x]!;
        if (index === transparent) continue;
        this.pixels[to] = colors[index * 3] ?? 0;
        this.pixels[to + 1] = colors[index * 3 + 1] ?? 0;
        this.pixels[to + 2] = colors[index * 3 + 2] ?? 0;
        this.pixels[to + 3] = 255;
      }
    }
  }
  private clear(area: Area): void {
    this.opaque = false;
    for (let y = area.top; y < area.top + area.height; y++) {
      const start = (y * this.width + area.left) * 4;
      this.pixels.fill(0, start, start + area.width * 4);
    }
  }
  private covered(): boolean {
    for (let at = 3; at < this.pixels.length; at += 4)
      if (!this.pixels[at]) return false;
    return true;
  }
}

/** Rows of an interlaced frame, back in reading order. */
function straighten(indexes: Uint8Array, area: Area): Uint8Array {
  const result = new Uint8Array(indexes.length);
  let from = 0;
  for (const [start, step] of [
    [0, 8],
    [4, 8],
    [2, 4],
    [1, 2],
  ] as const)
    for (let y = start; y < area.height; y += step, from += area.width)
      result.set(indexes.subarray(from, from + area.width), y * area.width);
  return result;
}
