/**
 * Ping in 3D (owner's model of 25/12/2026), rendered to one picture with the
 * pieces side by side. The page only moves the pieces: no 3D code is loaded.
 * `at` is where a piece sits in the picture and `box` where it belongs in its
 * own drawing.
 */
interface Piece {
  at: readonly [number, number];
  box: readonly [number, number, number, number];
}
const picture = { href: '/ping-welcome.webp', width: 1294, height: 1030 };
const pieces = {
  head: { at: [0, 0], box: [301, 221, 687, 657] },
  closedEyes: { at: [291, 727], box: [435, 605, 243, 95] },
  hand: { at: [0, 727], box: [58, 511, 291, 303] },
  padlock: { at: [687, 0], box: [223, 202, 607, 727] },
} as const satisfies Record<string, Piece>;

function piece(name: keyof typeof pieces, className: string): string {
  const { at, box } = pieces[name];
  const [x, y, width, height] = box;
  return `<g class="${className}"><svg x="${x}" y="${y}" width="${width}" height="${height}" viewBox="${at[0]} ${at[1]} ${width} ${height}"><image href="${picture.href}" width="${picture.width}" height="${picture.height}"/></svg></g>`;
}

function figure(viewBox: string, content: string): string {
  return `<svg class="welcome-ping" viewBox="${viewBox}" aria-hidden="true" focusable="false">${content}</svg>`;
}

/** Waves and blinks. */
export function wavingPing(): string {
  return figure(
    '46 196 954 704',
    piece('hand', 'welcome-ping-hand') +
      `<g class="welcome-ping-head">${piece('head', 'welcome-ping-face')}${piece('closedEyes', 'welcome-ping-blink')}</g>`,
  );
}

/** Holds a padlock. */
export function guardingPing(): string {
  return figure('210 180 633 770', piece('padlock', 'welcome-ping-head'));
}
