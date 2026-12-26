/**
 * A plain MP4 around encoded H.264 frames (26/12/2026): one silent video
 * track, the movie box first and no metadata, which is the exact shape
 * `mp4-inspection` accepts for a sticker. Only the container is written here;
 * the device's own encoder made the frames.
 */
export interface ClipSample {
  bytes: Uint8Array;
  key: boolean;
  /** How long the frame stays on screen, in milliseconds. */
  duration: number;
}
export interface ClipTrack {
  width: number;
  height: number;
  /** The decoder configuration record (`avcC`) given by the encoder. */
  configuration: Uint8Array;
  samples: readonly ClipSample[];
}
type Part = number[] | Uint8Array;

const timescale = 1000;
const matrix = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000].flatMap(u32);

function u16(value: number): number[] {
  return [(value >>> 8) & 255, value & 255];
}
function u32(value: number): number[] {
  return [...u16(value >>> 16), ...u16(value & 65535)];
}
function text(value: string): number[] {
  return [...value].map((letter) => letter.charCodeAt(0));
}
function join(parts: readonly Part[]): Uint8Array<ArrayBuffer> {
  const result = new Uint8Array(
    parts.reduce((sum, part) => sum + part.length, 0),
  );
  let at = 0;
  for (const part of parts) {
    result.set(part, at);
    at += part.length;
  }
  return result;
}
function box(type: string, ...parts: Part[]): Uint8Array<ArrayBuffer> {
  const body = join(parts);
  return join([u32(body.length + 8), text(type), body]);
}
/** A box that starts with a version (0) and flags. */
function full(type: string, flags: number, ...parts: Part[]) {
  return box(type, u32(flags), ...parts);
}

function sampleEntry(track: ClipTrack): Uint8Array {
  return box(
    'avc1',
    [...u32(0), ...u16(0), ...u16(1)],
    new Uint8Array(16),
    [...u16(track.width), ...u16(track.height)],
    // 72 dpi in both directions, one frame per sample.
    [...u32(0x480000), ...u32(0x480000), ...u32(0), ...u16(1)],
    new Uint8Array(32),
    [...u16(24), ...u16(0xffff)],
    box('avcC', track.configuration),
  );
}
function sampleTable(track: ClipTrack, dataStart: number): Uint8Array {
  const { samples } = track,
    keys = samples.flatMap((sample, index) => (sample.key ? [index + 1] : []));
  return box(
    'stbl',
    full('stsd', 0, u32(1), sampleEntry(track)),
    full(
      'stts',
      0,
      u32(samples.length),
      samples.flatMap((sample) => [...u32(1), ...u32(sample.duration)]),
    ),
    full('stss', 0, u32(keys.length), keys.flatMap(u32)),
    // Every frame sits in one chunk.
    full('stsc', 0, [1, 1, samples.length, 1].flatMap(u32)),
    full(
      'stsz',
      0,
      u32(0),
      u32(samples.length),
      samples.flatMap((sample) => u32(sample.bytes.length)),
    ),
    full('stco', 0, u32(1), u32(dataStart)),
  );
}
function movie(track: ClipTrack, dataStart: number): Uint8Array {
  const duration = track.samples.reduce((sum, item) => sum + item.duration, 0);
  return box(
    'moov',
    full(
      'mvhd',
      0,
      [0, 0, timescale, duration, 0x10000].flatMap(u32),
      [...u16(0x100), ...u16(0), ...u32(0), ...u32(0)],
      matrix,
      new Uint8Array(24),
      u32(2),
    ),
    box(
      'trak',
      full('tkhd', 3, [0, 0, 1, 0, duration, 0, 0, 0, 0].flatMap(u32), matrix, [
        ...u32(track.width * 65536),
        ...u32(track.height * 65536),
      ]),
      box(
        'mdia',
        full(
          'mdhd',
          0,
          [0, 0, timescale, duration].flatMap(u32),
          // Undetermined language.
          [...u16(0x55c4), ...u16(0)],
        ),
        full('hdlr', 0, u32(0), text('vide'), new Uint8Array(12), [0]),
        box(
          'minf',
          full('vmhd', 1, new Uint8Array(8)),
          box('dinf', full('dref', 0, u32(1), full('url ', 1))),
          sampleTable(track, dataStart),
        ),
      ),
    ),
  );
}

export function writeMp4(track: ClipTrack): Uint8Array<ArrayBuffer> {
  if (!track.samples.length || !track.samples[0]?.key)
    throw new Error('A clip starts with a complete frame.');
  const head = box('ftyp', text('isom'), u32(0x200), text('isomiso2avc1mp41'));
  // The movie box has the same length whatever the offset written in it.
  const dataStart = head.length + movie(track, 0).length + 8;
  return join([
    head,
    movie(track, dataStart),
    box('mdat', ...track.samples.map((sample) => sample.bytes)),
  ]);
}
