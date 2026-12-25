import { t } from '../../shared/i18n/index.ts';
import { icon } from './icons.ts';

/** A drawn owl for the example handle, in the theme's own colors. */
const owl =
  '<svg class="welcome-avatar" data-public viewBox="0 0 64 64" aria-hidden="true" focusable="false"><path class="welcome-owl-body" d="M13 14c5 0 8 2 10 4a24 24 0 0 1 18 0c2-2 5-4 10-4 0 5-1 8-2 11 3 5 4 9 4 14v25H11V39c0-5 1-9 4-14-1-3-2-6-2-11Z"/><circle class="welcome-owl-eye" cx="23.5" cy="33" r="9"/><circle class="welcome-owl-eye" cx="40.5" cy="33" r="9"/><circle class="welcome-owl-pupil" cx="25" cy="33" r="4.5"/><circle class="welcome-owl-pupil" cx="39" cy="33" r="4.5"/><path class="welcome-owl-beak" d="m32 38 4 5-4 5-4-5Z"/></svg>';

/**
 * One person seen from two sides: the same two facts are hidden on the public
 * card and open on the contact's card.
 */
export function identityExample(): string {
  return `<div class="welcome-identities" role="group" aria-label="${t('Example profiles')}">
    <div class="welcome-identity">
      <p class="welcome-identity-head">${icon('globe')}${t('Everyone sees')}</p>
      <p class="welcome-identity-person">${owl}<span><strong>@nightowl</strong><small>${t('Public profile')}</small></span></p>
      <div class="welcome-identity-said"><p>${t('Who else is still up?')}</p><p>${icon('vote')}42${icon('comment')}17</p></div>
      ${fact(t('Private name'), null)}
      ${fact(t('Wallet'), null)}
    </div>
    <div class="welcome-identity" data-private>
      <p class="welcome-identity-head">${icon('lock')}${t('Your contacts see')}</p>
      <p class="welcome-identity-person"><span class="welcome-avatar" aria-hidden="true">M</span><span><strong>Mia</strong><small>${t('Private chat')}</small></span></p>
      <div class="welcome-identity-said"><p>${t('Call me when you land!')}</p></div>
      ${fact(t('Private name'), 'Mia')}
      ${fact(t('Wallet'), '0x71c4…4E9b')}
    </div>
  </div>`;
}

function fact(name: string, value: string | null): string {
  return `<p class="welcome-fact"><span>${name}</span>${
    value === null
      ? `<em>${icon('hidden')}${t('Hidden')}</em>`
      : `<b>${value}</b>`
  }</p>`;
}
