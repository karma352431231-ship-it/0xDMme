import { t } from '../../shared/i18n/index.ts';
import { guardingPing, wavingPing } from './ping-figures.ts';

/** Authored text only: no account, message or server value enters this markup. */
export function welcomeMarkup(protectedMessaging: boolean): string {
  return `<div class="welcome-bar" data-welcome-part>
  <a class="welcome-brand" href="/"><img src="/logo.svg" alt="" width="34" height="34"/><span>0xDMme</span></a>
  <a class="welcome-link" href="#communities">${t('Communities')}</a>
  <button class="welcome-enter" type="button" data-welcome-enter>${t('Sign in')}</button>
</div>
<section class="welcome-hero">
  <div class="welcome-lead">
    <div data-welcome-part>
      <h2 class="welcome-title">${t('Wallet to wallet, and no one else.')}</h2>
      <p class="welcome-intro">${
        protectedMessaging
          ? t(
              'Private chats, groups and status updates, end-to-end encrypted with post-quantum protection.',
            )
          : t('Private chats, groups and status updates, end-to-end encrypted.')
      } ${t('Your wallet is your account: no phone number, no email.')}</p>
    </div>
    <div class="welcome-sign-in" data-welcome-sign-in></div>
  </div>
  <div class="welcome-stage" data-welcome-part>${wavingPing()}</div>
</section>
${sealedSection()}
${protectedMessaging ? quantumSection() : ''}
${featureSection(protectedMessaging)}
${publicSection()}
<footer class="welcome-footer" data-welcome-part data-welcome-links></footer>`;
}

/** The same three messages, as people read them and as the server keeps them. */
function sealedSection(): string {
  const rows = [
    {
      side: 'in',
      content: t('gm! Are we still on for Friday?'),
      stored: '9f3ac41e 07b2d85a e6610f7c 34d9ab02 5ce87f19',
    },
    {
      side: 'out',
      content: t('Yes. Same place, 8 pm.'),
      stored: '51d08e6b c2f7943a 0ba61de5 78fc2093',
    },
    {
      side: 'out',
      content: `<span class="welcome-once" aria-hidden="true">1</span>${t('View-once photo')}`,
      stored: 'e47b1c90 3da5f862 96be0174 ad2c58ff 10e9b73d 6fc4028a',
    },
  ];
  return `<section class="welcome-section" data-welcome-part>
  <h2>${t("We carry the message. We can't read it.")}</h2>
  <p class="welcome-text">${t('Your device seals each message before it leaves, and only the devices in the conversation can open it. Our server delivers the sealed copy. It still sees delivery details, such as when a message was sent.')}</p>
  <div class="welcome-sealed" role="group" aria-label="${t('Example conversation')}">
    <p class="welcome-sealed-head">${t('On your devices')}</p>
    <p class="welcome-sealed-head">${t('On our server')}</p>
    ${rows
      .map(
        (row) =>
          `<p class="welcome-bubble" data-side="${row.side}"><span>${row.content}</span></p><p class="welcome-stored" aria-label="${t('Unreadable data')}">${row.stored}</p>`,
      )
      .join('')}
  </div>
</section>`;
}

function quantumSection(): string {
  return `<section class="welcome-section welcome-quantum" data-welcome-part data-welcome-quantum>
  <div class="welcome-stage">${guardingPing()}</div>
  <div>
    <h2>${t('Ready before quantum computers are.')}</h2>
    <p class="welcome-text">${t('Someone could copy encrypted messages today and wait for a machine strong enough to open them. 0xDMme seals every private message with two methods together, and both would have to be broken.')}</p>
    <dl class="welcome-keys">
      <div><dt>X25519</dt><dd>${t('The encryption trusted across the internet today')}</dd></div>
      <div><dt>ML-KEM-768</dt><dd>${t('The standard designed to resist quantum attacks')}</dd></div>
    </dl>
    <p class="welcome-scope">${t('Covers private chats, groups and status updates. Wallet signatures, voice calls and public posts are not part of it.')}</p>
  </div>
</section>`;
}

function featureSection(protectedMessaging: boolean): string {
  const features: [string, string][] = [
    [
      t('You decide who gets in'),
      t('Nobody can message you until you accept the request.'),
    ],
    [t('Groups'), t('Up to 200 people, sealed like any private chat.')],
    [t('View once'), t('Messages, photos and files that open a single time.')],
    [
      t('Status'),
      t('Share with approved contacts. It disappears after 24 hours.'),
    ],
    [
      t('Voice, stickers and GIFs'),
      t('The everyday things, in private chats and groups.'),
    ],
    [
      t('All your devices'),
      t('Link a phone or computer with a QR code, and remove it any time.'),
    ],
  ];
  if (protectedMessaging)
    features.push([
      t('Recovery code'),
      t(
        'Lost every device? Your wallet and a code only you hold bring your messages back.',
      ),
    ]);
  return `<section class="welcome-section welcome-inside" data-welcome-part>
  <h2>${t('Everything a good chat needs.')}</h2>
  <dl class="welcome-features">${features
    .map(([name, text]) => `<div><dt>${name}</dt><dd>${text}</dd></div>`)
    .join('')}</dl>
</section>`;
}

/** Two identities that never meet: contacts see one, the web sees the other. */
function publicSection(): string {
  return `<section class="welcome-section welcome-public" data-welcome-part>
  <div>
    <h2>${t('A public side, only if you want one.')}</h2>
    <p class="welcome-text">${t('Post, reply and vote in open communities under an @handle. Your public profile never shows your wallet or your private name.')}</p>
    <a class="welcome-browse" href="#communities">${t('Browse communities')}</a>
  </div>
  <div class="welcome-identities" role="group" aria-label="${t('Example profiles')}">
    <p><span class="welcome-avatar" aria-hidden="true">M</span><span><strong>Mia</strong><small>0x71c4…4E9b</small></span><em>${t('Your contacts')}</em></p>
    <p><span class="welcome-avatar" data-public aria-hidden="true">@</span><span><strong>@nightowl</strong><small>${t('Posts and replies')}</small></span><em>${t('Everyone')}</em></p>
  </div>
</section>`;
}
