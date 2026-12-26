import { t } from '../../shared/i18n/index.ts';
import { calmMotion } from './playback.ts';

/**
 * The summary beside the page and the light at its edges (owner, 26/12/2026).
 * Both follow the section being read: Ping travels along the summary and
 * changes face, and the light changes color. Each stop is one section, in the
 * order of the page.
 */
const stopIds = [
  'ranking',
  'climb',
  'communities',
  'identity',
  'private',
  'quantum',
  'create',
] as const;
type StopId = (typeof stopIds)[number];

/** One picture holds a face per stop, side by side, in the order above. */
const face = { width: 144, height: 136 };

/** What stays between two stops when the page ends before the later one. */
const closestStops = 120;
/** The page's top bar covers this much of a section. */
const barHeight = 64;

function guideStops(protectedMessaging: boolean): [StopId, string][] {
  const names: Record<StopId, string> = {
    ranking: t('Ranking'),
    climb: t('How to climb'),
    communities: t('Communities'),
    identity: t('Identity'),
    private: t('Private chats'),
    quantum: protectedMessaging ? t('Post-quantum') : '',
    create: t('Create yours'),
  };
  return stopIds.filter((id) => names[id]).map((id) => [id, names[id]]);
}

export function pageGuide(protectedMessaging: boolean): string {
  const stops = guideStops(protectedMessaging);
  return `<div class="welcome-light" data-welcome-part aria-hidden="true"><div><i></i><i></i></div></div>
<div class="welcome-guide" data-welcome-part><nav aria-label="${t('On this page')}">
  <div class="welcome-guide-line"><i></i></div>
  <ol>${stops.map(([id, name]) => `<li><button type="button" data-guide-stop="${id}"><i></i><span>${name}</span></button></li>`).join('')}</ol>
  <div class="welcome-guide-ping" aria-hidden="true">${stops
    .map(
      ([id]) =>
        `<svg viewBox="${stopIds.indexOf(id) * face.width} 0 ${face.width} ${face.height}" focusable="false"><image href="/ping-guide.webp" width="${stopIds.length * face.width}" height="${face.height}"/></svg>`,
    )
    .join('')}</div>
</nav></div>`;
}

/**
 * Where each section is reached while scrolling. The last one is always the
 * end of the page, and the ones a tall window would never reach stay just
 * before it, so every stop can be visited.
 */
export function stopPositions(tops: number[], end: number): number[] {
  const positions = [...tops];
  positions[positions.length - 1] = end;
  for (let index = positions.length - 2; index >= 0; index--)
    positions[index] = Math.max(
      0,
      Math.min(positions[index]!, positions[index + 1]! - closestStops),
    );
  positions[0] = 0;
  return positions;
}

/**
 * Ping's place in the summary, in stops. It rests on a stop while its section
 * is read and travels only near the change.
 */
export function guidePlace(positions: number[], y: number): number {
  const last = positions.length - 1;
  let index = 0;
  while (index < last && y >= positions[index + 1]! - 1) index++;
  if (index === last) return last;
  const start = positions[index]!,
    read = (y - start) / (positions[index + 1]! - start),
    travel = Math.min(1, Math.max(0, (read - 0.6) / 0.4));
  return index + travel * travel * (3 - 2 * travel);
}

/** Keeps the summary and the light on the section being read. */
export function followReading(page: HTMLElement, signal: AbortSignal): void {
  const scroller = page.closest('main')!,
    guide = page.querySelector<HTMLElement>('.welcome-guide')!,
    stops = [...guide.querySelectorAll<HTMLButtonElement>('[data-guide-stop]')],
    faces = [...guide.querySelectorAll('.welcome-guide-ping > svg')],
    sections = [
      ...page.querySelectorAll<HTMLElement>('.welcome-hero, .welcome-section'),
    ];
  const positions = () =>
    stopPositions(
      sections.map((section) => section.offsetTop - barHeight),
      scroller.scrollHeight - scroller.clientHeight,
    );
  const show = () => {
    const place = guidePlace(positions(), scroller.scrollTop),
      current = Math.round(place),
      shown = calmMotion() ? current : place;
    guide.style.setProperty('--place', String(shown));
    guide.style.setProperty('--read', String(shown / (stops.length - 1)));
    page.dataset['reading'] = stops[current]!.dataset['guideStop'];
    stops.forEach((stop, index) => {
      stop.toggleAttribute('data-read', index < current);
      if (index === current) stop.setAttribute('aria-current', 'true');
      else stop.removeAttribute('aria-current');
    });
    faces.forEach((picture, index) =>
      picture.toggleAttribute('data-shown', index === current),
    );
  };
  let frame = 0;
  const follow = () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(show);
  };
  stops.forEach((stop, index) =>
    stop.addEventListener(
      'click',
      () =>
        scroller.scrollTo({
          top: positions()[index]!,
          behavior: calmMotion() ? 'instant' : 'smooth',
        }),
      { signal },
    ),
  );
  scroller.addEventListener('scroll', follow, { passive: true, signal });
  window.addEventListener('resize', follow, { signal });
  signal.addEventListener('abort', () => cancelAnimationFrame(frame), {
    once: true,
  });
  show();
}
