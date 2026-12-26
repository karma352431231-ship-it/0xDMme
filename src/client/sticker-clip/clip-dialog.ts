import {
  currentLanguage,
  t,
  translatedError,
} from '../../shared/i18n/index.ts';
import type { PublicStickerFile } from '../../shared/public-stickers/index.ts';
import { layoutLength } from '../display-scale/index.ts';
import { canMakeClips, longestClip, stickerFromVideo } from './video.ts';
import type { ClipChoice } from './video.ts';

const shortest = 0.5;
const step = 0.1;

/**
 * Asks which part of a video becomes the sticker and makes it; null when the
 * person cancels. The preview repeats the chosen part.
 */
export async function chooseClip(
  picture: Blob,
): Promise<PublicStickerFile | null> {
  if (!(await canMakeClips()))
    throw new Error('This device cannot make stickers from videos.');
  const url = URL.createObjectURL(picture),
    video = document.createElement('video');
  try {
    await load(video, url);
    return await new ClipDialog(video).result();
  } finally {
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(url);
  }
}
function load(video: HTMLVideoElement, url: string): Promise<void> {
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  return new Promise((resolve, reject) => {
    const refuse = (): void =>
      reject(new Error('This video cannot be opened on this device.'));
    const timer = setTimeout(refuse, 20_000);
    video.addEventListener(
      'loadeddata',
      () => {
        clearTimeout(timer);
        if (video.videoWidth && Number.isFinite(video.duration)) resolve();
        else refuse();
      },
      { once: true },
    );
    video.addEventListener('error', refuse, { once: true });
    video.src = url;
    video.load();
  });
}
function seconds(value: number): string {
  return value.toLocaleString(currentLanguage(), {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
}

class ClipDialog {
  private readonly video: HTMLVideoElement;
  private readonly dialog = document.createElement('dialog');
  private readonly stage = document.createElement('div');
  private readonly status = document.createElement('p');
  private readonly start = slider();
  private readonly length = slider();
  private readonly apply = button(t('Create sticker'), 'image-crop-apply');
  private readonly closed = new AbortController();
  private readonly choice: ClipChoice;
  private working = false;

  constructor(video: HTMLVideoElement) {
    this.video = video;
    this.choice = {
      start: 0,
      length: Math.min(3, longestClip, video.duration),
      x: 0.5,
      y: 0.5,
    };
  }
  result(): Promise<PublicStickerFile | null> {
    return new Promise((resolve) => {
      const opener = document.activeElement;
      const finish = (file: PublicStickerFile | null): void => {
        this.closed.abort();
        this.video.pause();
        this.dialog.close();
        this.dialog.remove();
        if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
        resolve(file);
      };
      this.build(finish);
      document.body.append(this.dialog);
      this.dialog.showModal();
      this.update();
      this.preview();
    });
  }
  private build(finish: (file: PublicStickerFile | null) => void): void {
    const header = document.createElement('header'),
      title = document.createElement('strong'),
      note = document.createElement('p'),
      room = document.createElement('div'),
      cancel = button(t('crop.cancel'), 'image-crop-cancel');
    title.textContent = t('Video sticker');
    this.dialog.className = 'image-crop-dialog sticker-clip-dialog';
    this.dialog.setAttribute('aria-label', t('Video sticker'));
    header.append(cancel, title, this.apply);
    this.stage.className = 'sticker-clip-stage';
    this.stage.tabIndex = 0;
    this.stage.setAttribute('aria-label', t('Drag to choose the framed part'));
    this.stage.append(this.video);
    room.className = 'sticker-clip-room';
    room.append(this.stage);
    note.className = 'image-crop-note';
    note.textContent = t(
      'Up to 10 seconds, without sound. The video stays on your device.',
    );
    this.status.className = 'sticker-clip-status';
    this.status.setAttribute('role', 'status');
    this.dialog.append(
      header,
      room,
      this.start.row,
      this.length.row,
      this.status,
      note,
    );
    cancel.addEventListener('click', () => finish(null));
    this.dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      finish(null);
    });
    this.apply.addEventListener('click', () => void this.create(finish));
    this.start.input.addEventListener('input', () => this.trim());
    this.length.input.addEventListener('input', () => this.trim());
    this.bindFraming();
    // The preview returns to the start of the part when it reaches its end.
    this.video.addEventListener('timeupdate', () => this.repeat(), {
      signal: this.closed.signal,
    });
    this.video.addEventListener('ended', () => this.preview(), {
      signal: this.closed.signal,
    });
  }
  private async create(
    finish: (file: PublicStickerFile | null) => void,
  ): Promise<void> {
    if (this.working) return;
    this.setWorking(true);
    this.status.textContent = t('Creating the sticker…');
    try {
      const file = await stickerFromVideo(
        this.video,
        { ...this.choice },
        this.closed.signal,
      );
      if (!this.closed.signal.aborted) finish(file);
    } catch (error: unknown) {
      if (this.closed.signal.aborted) return;
      this.status.textContent =
        error instanceof Error
          ? translatedError(error.message)
          : t('Could not prepare the sticker.');
      this.setWorking(false);
      this.preview();
    }
  }
  private setWorking(working: boolean): void {
    this.working = working;
    this.apply.disabled = working;
    this.start.input.disabled = working;
    this.length.input.disabled = working;
  }
  private preview(): void {
    if (this.working || this.closed.signal.aborted) return;
    this.video.currentTime = this.choice.start;
    // Without autoplay the still picture of the start is shown instead.
    this.video.play().catch(() => undefined);
  }
  private repeat(): void {
    const { start, length } = this.choice;
    if (!this.working && this.video.currentTime >= start + length)
      this.preview();
  }
  /** Keeps the part inside the video and at most ten seconds long. */
  private trim(): void {
    const total = this.video.duration,
      least = Math.min(shortest, total);
    this.choice.start = Math.min(Number(this.start.input.value), total - least);
    this.choice.length = Math.min(
      Math.max(Number(this.length.input.value), least),
      longestClip,
      total - this.choice.start,
    );
    this.update();
    this.preview();
  }
  private update(): void {
    const { start, length, x, y } = this.choice,
      total = this.video.duration,
      least = Math.min(shortest, total);
    range(this.start.input, { min: 0, max: total - least, value: start });
    range(this.length.input, {
      min: least,
      max: Math.min(longestClip, total),
      value: length,
    });
    this.start.label.textContent = t('Start: {0} s', [seconds(start)]);
    this.length.label.textContent = t('Length: {0} s', [seconds(length)]);
    this.video.style.objectPosition = `${x * 100}% ${y * 100}%`;
  }
  private bindFraming(): void {
    this.stage.addEventListener('pointerdown', (event) =>
      this.stage.setPointerCapture(event.pointerId),
    );
    this.stage.addEventListener('pointermove', (event) => {
      if (!this.stage.hasPointerCapture(event.pointerId)) return;
      this.move(
        layoutLength(event.movementX, this.stage),
        layoutLength(event.movementY, this.stage),
      );
    });
    this.stage.addEventListener('keydown', (event) => {
      const steps: Record<string, [number, number]> = {
        ArrowLeft: [12, 0],
        ArrowRight: [-12, 0],
        ArrowUp: [0, 12],
        ArrowDown: [0, -12],
      };
      const chosen = steps[event.key];
      if (!chosen) return;
      event.preventDefault();
      this.move(...chosen);
    });
  }
  /** Moves the picture under the square by screen pixels. */
  private move(dx: number, dy: number): void {
    if (this.working) return;
    const { videoWidth, videoHeight } = this.video,
      scale = this.stage.clientWidth / Math.min(videoWidth, videoHeight),
      spareX = videoWidth * scale - this.stage.clientWidth,
      spareY = videoHeight * scale - this.stage.clientHeight;
    if (spareX > 0) this.choice.x = within(this.choice.x - dx / spareX);
    if (spareY > 0) this.choice.y = within(this.choice.y - dy / spareY);
    this.update();
  }
}

function within(value: number): number {
  return Math.min(1, Math.max(0, value));
}
function range(
  input: HTMLInputElement,
  to: { min: number; max: number; value: number },
): void {
  input.min = String(to.min);
  input.max = String(to.max);
  input.value = String(to.value);
}
function slider() {
  const row = document.createElement('label'),
    label = document.createElement('span'),
    input = document.createElement('input');
  row.className = 'sticker-clip-range';
  input.type = 'range';
  input.step = String(step);
  row.append(label, input);
  return { row, label, input };
}
function button(label: string, className: string): HTMLButtonElement {
  const node = document.createElement('button');
  node.type = 'button';
  node.className = className;
  node.textContent = label;
  return node;
}
