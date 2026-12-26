import { t } from '../../shared/i18n/index.ts';
import { icon } from './icons.ts';
import type { WelcomeIcon } from './icons.ts';
import { communityPhoto } from './ranking-example.ts';

/** A drawn owl for the example handle, in the theme's own colors. */
const owl =
  '<svg class="welcome-avatar" viewBox="0 0 64 64" aria-hidden="true" focusable="false"><path class="welcome-owl-body" d="M13 14c5 0 8 2 10 4a24 24 0 0 1 18 0c2-2 5-4 10-4 0 5-1 8-2 11 3 5 4 9 4 14v25H11V39c0-5 1-9 4-14-1-3-2-6-2-11Z"/><circle class="welcome-owl-eye" cx="23.5" cy="33" r="9"/><circle class="welcome-owl-eye" cx="40.5" cy="33" r="9"/><circle class="welcome-owl-pupil" cx="25" cy="33" r="4.5"/><circle class="welcome-owl-pupil" cx="39" cy="33" r="4.5"/><path class="welcome-owl-beak" d="m32 38 4 5-4 5-4-5Z"/></svg>';

/**
 * One person, two parts of the app: the public handle that communities see,
 * and the name and wallet that stay in private chats.
 */
export function identityExample(): string {
  return `<div class="welcome-identities" role="group" aria-label="${t('Example profiles')}">
    <p class="welcome-you"><span>${t('You')}</span></p>
    <div class="welcome-identity" data-public>
      ${place('globe', t('Communities'), t('Public'))}
      <p class="welcome-identity-person">${owl}<span><strong>@nightowl</strong><small>${t('Your public handle')}</small></span></p>
      <div class="welcome-identity-scene">
        <p class="welcome-identity-community">${communityPhoto('Sharki Classic')}<b>Sharki Classic</b></p>
        <p><b>@nightowl</b></p>
        <p>${t('Who else is still up?')}</p>
        <p class="welcome-identity-counts">${icon('vote')}42${icon('comment')}17</p>
      </div>
    </div>
    <div class="welcome-identity" data-private>
      ${place('lock', t('Chat'), t('Private'))}
      <p class="welcome-identity-person"><span class="welcome-avatar" aria-hidden="true">M</span><span><strong>Mia <i>0x71c4…4E9b</i></strong><small>${t('Your name and wallet')}</small></span></p>
      <div class="welcome-identity-scene">
        <p class="welcome-bubble" data-side="in"><span>${t('Did you land?')}</span></p>
        <p class="welcome-bubble" data-side="out"><span>${t('Just now. Call you in 5!')}</span></p>
      </div>
    </div>
  </div>`;
}

function place(symbol: WelcomeIcon, name: string, reach: string): string {
  return `<p class="welcome-identity-head">${icon(symbol)}<b>${name}</b><em>${reach}</em></p>`;
}
