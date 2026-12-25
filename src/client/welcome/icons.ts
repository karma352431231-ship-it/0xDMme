/** Line symbols of the home page, on the app's 24-unit icon grid. */
const paths = {
  people:
    'M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7ZM2.5 20c.4-3.6 3-5.5 6.5-5.5s6.1 1.9 6.5 5.5M16 4.3a3.5 3.5 0 0 1 0 6.4M18 14.9c2 .7 3.2 2.4 3.5 5.1',
  talk: 'M4 5h16v11h-8.5L7 20v-4H4ZM8 9.2h8M8 12.2h5',
  vote: 'M12 4 5 12h4v8h6v-8h4Z',
  back: 'M4 12a8 8 0 1 0 2.6-5.9M4 4v4.5h4.5',
  voices: 'M3 5h10v7H8l-3 2.8V12H3ZM16 9h5v7h-2v2.8L16 16h-5v-1.2',
  page: 'M4 4h16v16H4ZM4 9.5h16M7.5 13.5h5M7.5 16.5h8',
  discover: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM15.5 8.5l-2 5-5 2 2-5Z',
  door: 'M6 21V4l9-1v18M3 21h18M15 5h3v16M11.8 12v.2',
  shield:
    'M12 3l7.5 2.8V11c0 4.8-3 8-7.5 10-4.5-2-7.5-5.2-7.5-10V5.8ZM8.8 11.8l2.3 2.3 4.2-4.5',
  accept:
    'M10 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7ZM3.5 20c.4-3.6 3-5.5 6.5-5.5 1 0 1.9.2 2.7.5M14.5 18l2.2 2.2 4.3-4.7',
  once: 'M12 3a9 9 0 0 1 9 9M21 12a9 9 0 0 1-9 9M9 20.5A9 9 0 0 1 3.5 15M3.5 9A9 9 0 0 1 9 3.5M10.5 9.5 12.5 8.3V16',
  status:
    'M12 3a9 9 0 0 1 7.8 4.5M21 12a9 9 0 0 1-4.5 7.8M12 21a9 9 0 0 1-7.8-4.5M3 12a9 9 0 0 1 4.5-7.8M12 15.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Z',
  voice:
    'M12 14.5a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v5.5a3 3 0 0 0 3 3ZM5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3',
  devices: 'M3 5h13v3M3 5v10h8M7 19h4M14 10.5h7V21h-7ZM17.5 18v.1',
  key: 'M8 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM12 12h9v3.5M17 12v2.5',
  server: 'M4 4h16v6.5H4ZM4 13.5h16V20H4ZM7.5 7.2v.1M7.5 16.7v.1',
  comment: 'M4 5h16v11h-8.5L7 20v-4H4Z',
  lock: 'M5 11h14v10H5ZM8 11V7.5a4 4 0 0 1 8 0V11M12 15v2',
  globe:
    'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM3 12h18M12 3c5 5 5 13 0 18M12 3c-5 5-5 13 0 18',
  hidden:
    'M4 4l16 16M9.5 6.2C15 4.6 19.3 8 21.5 12c-.7 1.3-1.6 2.5-2.7 3.5M6.3 7.8C4.7 9 3.4 10.5 2.5 12c2.7 4.9 8 7.6 13 5.2M10 10.2a2.8 2.8 0 0 0 3.9 3.9',
} as const;
export type WelcomeIcon = keyof typeof paths;

export function icon(name: WelcomeIcon): string {
  return `<svg class="welcome-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="${paths[name]}"/></svg>`;
}
/** The brand's gradient for the strokes, once per page. */
export const iconInk =
  '<svg class="welcome-ink" width="0" height="0" aria-hidden="true" focusable="false"><linearGradient id="welcome-ink" gradientUnits="userSpaceOnUse" x1="2" y1="2" x2="22" y2="22"><stop/><stop offset=".55"/><stop offset="1"/></linearGradient></svg>';
