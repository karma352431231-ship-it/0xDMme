import { writeMp4 } from './mp4-writer.ts';

/** What the encoder is asked for. */
export interface ClipSize {
  width: number;
  height: number;
  bitrate: number;
}
interface EncodedFrame {
  bytes: Uint8Array;
  key: boolean;
  /** Milliseconds from the start of the clip. */
  at: number;
}
export const clipFrameRate = 24;
// Constrained Baseline, level 3.0: every phone decodes it and it has no
// reordered frames, so the frames are stored in the order they are shown.
const codec = 'avc1.42e01e';

function configuration(size: ClipSize): VideoEncoderConfig {
  return {
    codec,
    ...size,
    framerate: clipFrameRate,
    avc: { format: 'avc' },
  };
}
/** Whether this device can encode such a clip by itself. */
export async function canEncodeClip(size: ClipSize): Promise<boolean> {
  if (!('VideoEncoder' in globalThis)) return false;
  try {
    const support = await VideoEncoder.isConfigSupported(configuration(size));
    return support.supported === true;
  } catch {
    return false;
  }
}

/** Encodes canvas frames with the device's own H.264 encoder. */
export class ClipEncoder {
  private readonly size: ClipSize;
  private readonly encoder: VideoEncoder;
  private readonly frames: EncodedFrame[] = [];
  private description: Uint8Array | null = null;
  private failure: Error | null = null;
  private last = -1;
  constructor(size: ClipSize) {
    this.size = size;
    this.encoder = new VideoEncoder({
      output: (chunk, metadata) => this.keep(chunk, metadata),
      error: (error) => {
        this.failure = error;
      },
    });
    this.encoder.configure(configuration(size));
  }
  private keep(
    chunk: EncodedVideoChunk,
    metadata?: EncodedVideoChunkMetadata,
  ): void {
    const bytes = new Uint8Array(chunk.byteLength);
    chunk.copyTo(bytes);
    const description = metadata?.decoderConfig?.description;
    if (description && !this.description)
      this.description = ArrayBuffer.isView(description)
        ? new Uint8Array(
            description.buffer,
            description.byteOffset,
            description.byteLength,
          ).slice()
        : new Uint8Array(description).slice();
    this.frames.push({
      bytes,
      key: chunk.type === 'key',
      at: Math.round(chunk.timestamp / 1000),
    });
  }
  /** Adds the canvas as it is now, shown from `at` milliseconds on. */
  add(canvas: HTMLCanvasElement, at: number): void {
    if (this.failure) throw this.failure;
    const time = Math.round(at);
    if (time <= this.last) return;
    // A device that falls behind skips frames instead of piling them up.
    if (this.encoder.encodeQueueSize > clipFrameRate) return;
    const frame = new VideoFrame(canvas, { timestamp: time * 1000 });
    try {
      this.encoder.encode(frame, { keyFrame: this.last < 0 });
      this.last = time;
    } finally {
      frame.close();
    }
  }
  /** Lets a source that is faster than the encoder wait for it. */
  async ready(): Promise<void> {
    while (!this.failure && this.encoder.encodeQueueSize > clipFrameRate / 2)
      await new Promise((resolve) => setTimeout(resolve, 5));
    if (this.failure) throw this.failure;
  }
  /** The finished MP4; `end` is where the last frame stops, in milliseconds. */
  async finish(end: number): Promise<Uint8Array<ArrayBuffer>> {
    await this.encoder.flush();
    if (this.failure) throw this.failure;
    const frames = this.frames,
      first = frames[0];
    if (!first || !this.description)
      throw new Error('This device could not create the video sticker.');
    return writeMp4({
      width: this.size.width,
      height: this.size.height,
      configuration: this.description,
      samples: frames.map((frame, index) => ({
        bytes: frame.bytes,
        key: frame.key,
        duration: Math.max(
          1,
          Math.round(frames[index + 1]?.at ?? end) - frame.at,
        ),
      })),
    });
  }
  close(): void {
    if (this.encoder.state !== 'closed') this.encoder.close();
  }
}

/**
 * Encodes at a bitrate that fits `limit` bytes. Encoders overshoot by
 * different amounts, so a larger result is made again with what it missed by.
 */
export async function encodeWithin(
  target: { width: number; height: number; seconds: number; limit: number },
  render: (encoder: ClipEncoder) => Promise<number>,
): Promise<Uint8Array<ArrayBuffer>> {
  let bitrate = Math.min(
    1_800_000,
    (target.limit * 8 * 0.75) / Math.max(0.5, target.seconds),
  );
  for (let attempt = 0; attempt < 3; attempt++) {
    const encoder = new ClipEncoder({
      width: target.width,
      height: target.height,
      bitrate: Math.round(bitrate),
    });
    try {
      const bytes = await encoder.finish(await render(encoder));
      if (bytes.length <= target.limit) return bytes;
      bitrate *= (0.8 * target.limit) / bytes.length;
    } finally {
      encoder.close();
    }
  }
  throw new Error('This clip is too detailed. Choose a shorter part.');
}
