/**
 * Ping in 3D (owner's model of 25/12/2026), rendered to pictures with the
 * pieces side by side. The page only moves the pieces: no 3D code is loaded.
 * `at` is where a piece sits in its picture and `box` where it belongs in its
 * own drawing.
 */
interface Piece {
  from: keyof typeof pictures;
  at: readonly [number, number];
  box: readonly [number, number, number, number];
}
const pictures = {
  opening: { href: '/ping-welcome.webp', width: 1294, height: 1030 },
  scenes: { href: '/ping-scenes.webp', width: 1170, height: 871 },
} as const;
const pieces = {
  head: { from: 'opening', at: [0, 0], box: [301, 221, 687, 657] },
  closedEyes: { from: 'opening', at: [291, 727], box: [435, 605, 243, 95] },
  hand: { from: 'opening', at: [0, 727], box: [58, 511, 291, 303] },
  padlock: { from: 'opening', at: [687, 0], box: [223, 202, 607, 727] },
  secret: { from: 'scenes', at: [617, 0], box: [243, 178, 553, 634] },
  cheer: { from: 'scenes', at: [0, 0], box: [264, 197, 617, 574] },
  cheerLeft: { from: 'scenes', at: [0, 574], box: [54, 246, 269, 273] },
  cheerRight: { from: 'scenes', at: [269, 574], box: [772, 271, 276, 297] },
} as const satisfies Record<string, Piece>;

function piece(name: keyof typeof pieces, className: string): string {
  const { from, at, box } = pieces[name];
  const picture = pictures[from];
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

/** Asks for silence, with a wink. */
export function secretPing(): string {
  return figure('243 164 553 648', piece('secret', 'welcome-ping-head'));
}

/** Celebrates with both hands up. */
export function cheeringPing(): string {
  return figure(
    '54 180 994 591',
    piece('cheerLeft', 'welcome-ping-cheer-left') +
      piece('cheerRight', 'welcome-ping-cheer-right') +
      piece('cheer', 'welcome-ping-head'),
  );
}
