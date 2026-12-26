import {
  publicStickerBytes,
  stickerFileFromBytes,
} from '../../shared/public-stickers/index.ts';
import type { PublicStickerFile } from '../../shared/public-stickers/index.ts';
import { canEncodeClip, clipFrameRate, encodeWithin } from './encoder.ts';
import type { ClipEncoder } from './encoder.ts';

export const clipSide = 480;
export const longestClip = 10;
const stallMs = 6_000;

/** The chosen part of a video, in seconds, and where its square sits
 * (0 to 1 along the longer side). */
export interface ClipChoice {
  start: number;
  length: number;
  x: number;
  y: number;
}

export function canMakeClips(): Promise<boolean> {
  return canEncodeClip({ width: clipSide, height: clipSide, bitrate: 1e6 });
}

/** The square of the video that `choice` frames, in video pixels. */
export function clipSquare(
  video: { videoWidth: number; videoHeight: number },
  choice: Pick<ClipChoice, 'x' | 'y'>,
): { left: number; top: number; side: number } {
  const side = Math.min(video.videoWidth, video.videoHeight);
  return {
    left: (video.videoWidth - side) * choice.x,
    top: (video.videoHeight - side) * choice.y,
    side,
  };
}

/** Moves the video to a moment and waits until its picture is there. */
function seek(
  video: HTMLVideoElement,
  time: number,
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const limit = AbortSignal.any([signal, AbortSignal.timeout(stallMs)]);
    video.addEventListener('seeked', () => resolve(), {
      once: true,
      signal: limit,
    });
    limit.addEventListener('abort', () => reject(stopped(signal)), {
      once: true,
    });
    video.currentTime = time;
  });
}
function stopped(signal: AbortSignal): Error {
  return signal.aborted
    ? new Error('Cancelled.')
    : new Error('The video stopped. Keep the app open and try again.');
}

/** Calls `show` with the time of each picture until it returns false. */
function play(
  video: HTMLVideoElement,
  signal: AbortSignal,
  show: (time: number) => boolean,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let watch = setTimeout(stall, stallMs);
    const finish = (error?: unknown): void => {
      clearTimeout(watch);
      signal.removeEventListener('abort', stall);
      video.removeEventListener('ended', ended);
      video.pause();
      if (error === undefined) resolve();
      else reject(error instanceof Error ? error : new Error('Invalid video.'));
    };
    function stall(): void {
      finish(stopped(signal));
    }
    function ended(): void {
      finish();
    }
    const next = (): void => {
      video.requestVideoFrameCallback((_now, frame) => {
        if (signal.aborted) return;
        clearTimeout(watch);
        watch = setTimeout(stall, stallMs);
        try {
          if (show(frame.mediaTime)) next();
          else finish();
        } catch (error: unknown) {
          finish(error);
        }
      });
    };
    signal.addEventListener('abort', stall, { once: true });
    video.addEventListener('ended', ended, { once: true });
    next();
    video.play().catch(finish);
  });
}

/**
 * Cuts the chosen part of a video into a sticker, on this device: 480 px
 * square, silent, at most ten seconds and 1 MB. The video itself never
 * leaves the device; the part plays once while its pictures are encoded.
 */
export async function stickerFromVideo(
  video: HTMLVideoElement,
  choice: ClipChoice,
  signal: AbortSignal,
): Promise<PublicStickerFile> {
  const canvas = document.createElement('canvas');
  canvas.width = clipSide;
  canvas.height = clipSide;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Could not prepare the sticker.');
  context.imageSmoothingQuality = 'high';
  const { left, top, side } = clipSquare(video, choice);
  const end = choice.length * 1000;
  const render = async (encoder: ClipEncoder): Promise<number> => {
    let origin = -1,
      due = 0;
    video.pause();
    await seek(video, choice.start, signal);
    await play(video, signal, (time) => {
      if (origin < 0) origin = time;
      const at = (time - origin) * 1000;
      if (at >= end) return false;
      // Half a frame early still counts, so 24 of 30 pictures are kept evenly.
      if (at + 500 / clipFrameRate < due) return true;
      context.drawImage(video, left, top, side, side, 0, 0, clipSide, clipSide);
      encoder.add(canvas, at);
      due += 1000 / clipFrameRate;
      return true;
    });
    return end;
  };
  return stickerFileFromBytes(
    await encodeWithin(
      {
        width: clipSide,
        height: clipSide,
        seconds: choice.length,
        limit: publicStickerBytes,
      },
      render,
    ),
    'video/mp4',
  );
}
