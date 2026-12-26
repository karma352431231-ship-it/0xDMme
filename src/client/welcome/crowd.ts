import { cheeringPing } from './ping-figures.ts';
import { communityPhotos } from './ranking-example.ts';

/** The owner's six more pictures (26/12/2026), side by side in one file. */
const guests = 6;
const side = 160;

/** The page's last scene: Ping celebrates with communities all around. */
export function communityCrowd(): string {
  const photos = Array.from(
    { length: guests },
    (_, index) =>
      // A pixel stays out on each side, so a neighbour never shows at the edge.
      `<span class="welcome-rank-photo"><svg viewBox="${index * side + 1} 1 ${side - 2} ${side - 2}" width="44" height="44" focusable="false"><image href="/crowd-communities.webp" width="${guests * side}" height="${side}"/></svg></span>`,
  ).join('');
  return `<div class="welcome-stage welcome-crowd" aria-hidden="true">${communityPhotos()}${photos}${cheeringPing()}</div>`;
}
