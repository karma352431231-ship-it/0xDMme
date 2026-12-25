export const calmMotion = (): boolean =>
  matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * Repeats a small scene while it can be seen, until `signal` ends it. `step`
 * draws the next moment and returns how long to leave it, in milliseconds.
 * Hovering holds the scene still for reading, once it is `readable`.
 */
export function playWhileSeen(
  host: HTMLElement,
  signal: AbortSignal,
  scene: { firstPause: number; readable: () => boolean; step: () => number },
): void {
  let visible = false,
    pause = scene.firstPause,
    timer = 0;
  const watch = new IntersectionObserver(([entry]) => {
    visible = entry?.isIntersecting ?? false;
  });
  watch.observe(host);
  const next = () => {
    const held = scene.readable() && host.matches(':hover');
    if (visible && !document.hidden && !held) pause = scene.step();
    timer = window.setTimeout(next, pause);
  };
  timer = window.setTimeout(next, pause);
  signal.addEventListener(
    'abort',
    () => {
      watch.disconnect();
      clearTimeout(timer);
    },
    { once: true },
  );
}
