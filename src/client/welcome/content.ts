import { t } from '../../shared/i18n/index.ts';
import { icon, iconInk } from './icons.ts';
import type { WelcomeIcon } from './icons.ts';
import { identityExample } from './identity-example.ts';
import {
  cheeringPing,
  guardingPing,
  secretPing,
  wavingPing,
} from './ping-figures.ts';
import { communityPhotos, rankingExample } from './ranking-example.ts';
import { sealedExample } from './sealed-example.ts';

/**
 * Communities lead the page (owner, 25/12/2026): the ranking opens it, and
 * private chats follow. Authored text only: no account, message or server
 * value enters this markup.
 */
export function welcomeMarkup(protectedMessaging: boolean): string {
  return `${iconInk}<div class="welcome-bar" data-welcome-part>
  <a class="welcome-brand" href="/"><img src="/logo.svg" alt="" width="34" height="34"/><span>0xDMme</span></a>
  <a class="welcome-link" href="#communities?view=explore">${t('Ranking')}</a>
  <a class="welcome-link" href="#communities">${t('Communities')}</a>
  <button class="welcome-enter" type="button" data-welcome-enter>${t('Sign in')}</button>
</div>
${heroSection(protectedMessaging)}
${rankingSection()}
${homeSection()}
${identitySection()}
${sealedSection()}
${protectedMessaging ? quantumSection() : ''}
${featureSection(protectedMessaging)}
<section class="welcome-section welcome-closing" data-welcome-part>
  <h2>${t('Bring your community.')}</h2>
  <p class="welcome-text">${t('Creating one is free, and every active community can reach the top.')}</p>
  <a class="welcome-browse" data-strong href="#communities?view=create">${t('Create community')}</a>
  <div class="welcome-stage welcome-crowd" aria-hidden="true">${communityPhotos()}${cheeringPing()}</div>
</section>
<footer class="welcome-footer" data-welcome-part data-welcome-links></footer>`;
}

function heroSection(protectedMessaging: boolean): string {
  return `<section class="welcome-hero">
  <div class="welcome-lead">
    <div data-welcome-part>
      <h2 class="welcome-title">${t('Active communities deserve the spotlight.')}</h2>
      <p class="welcome-intro">${t('X never cared about communities. Here they come first: the real, active ones climb the ranking, get discovered and bring in new people.')}</p>
    </div>
    <div class="welcome-actions">
      <div class="welcome-sign-in" data-welcome-sign-in></div>
      <a class="welcome-browse" data-welcome-part href="#communities">${t('Explore communities')}</a>
    </div>
    <p class="welcome-also" data-welcome-part>${
      protectedMessaging
        ? t(
            'Private chats and groups are built in, end-to-end encrypted with post-quantum protection.',
          )
        : t('Private chats and groups are built in, end-to-end encrypted.')
    }</p>
  </div>
  <div class="welcome-stage welcome-podium" data-welcome-part>
    ${wavingPing()}
    <div class="welcome-board">
      <p class="welcome-board-head"><strong>${t('Trending communities')}</strong><span>${t('Example')}</span></p>
      ${rankingExample()}
      <p class="welcome-board-note">${t('Fewest followers, most activity: Sharki Classic climbs to the top.')}</p>
      <a class="welcome-board-more" href="#communities?view=explore">${t('See the full ranking')}</a>
    </div>
  </div>
</section>`;
}

/** What Trending counts (rankingScore in shared/community-ranking). */
function rankingSection(): string {
  const signals: [WelcomeIcon, string][] = [
    ['people', t('People taking part')],
    ['talk', t('Posts that start conversations')],
    ['vote', t('Upvotes and shares')],
    ['back', t('Members who come back')],
    ['voices', t('Many voices, not just one')],
  ];
  return `<section class="welcome-section welcome-signals" data-welcome-part>
  <div>
    <h2>${t("You can't buy a spot here.")}</h2>
    <p class="welcome-text">${t("Trending follows what people do in a community. Follower counts don't move it and there are no paid boosts, so a small, lively community can pass a huge, quiet one.")}</p>
    <p class="welcome-text">${t('New communities also get a list of their own in their first week, and the people behind the posts have a ranking too.')}</p>
  </div>
  <div>
    <p class="welcome-signals-head">${t('What moves a community up')}</p>
    <ul>${signals.map(([symbol, signal]) => `<li>${icon(symbol)}${signal}</li>`).join('')}</ul>
  </div>
</section>`;
}

/** The app's own community stands in for the visitor's. */
function homeSection(): string {
  const parts: [WelcomeIcon, string, string][] = [
    [
      'page',
      t('A page of its own'),
      t('Your name, photo, banner and a short link to share anywhere.'),
    ],
    [
      'discover',
      t('Found by new people'),
      t(
        'Posts reach the Discover feed, in front of people who do not follow you yet.',
      ),
    ],
    [
      'door',
      t('Open doors'),
      t(
        'Anyone with a public profile can post and reply, without asking to join.',
      ),
    ],
    [
      'shield',
      t('Your team, your rules'),
      t('Name moderators, hand out badges and organize posts with tags.'),
    ],
  ];
  return `<section class="welcome-section" data-welcome-part>
  <h2>${t('A real home for your people.')}</h2>
  <div class="welcome-home">
    <div class="welcome-card" role="img" aria-label="${t('Example community page')}">
      <span class="welcome-card-banner"></span>
      <img class="welcome-card-photo" src="/logo.svg" alt="" width="84" height="84"/>
      <strong>0xDMme</strong>
      <small>0xdmme.app/communities/0xdmme</small>
      <p>${t('News, ideas and help from the people building the app.')}</p>
      <div class="welcome-card-tags"><span class="welcome-topic" data-topic="tech">${t('community.topic.tech')}</span><span>${t('News')}</span><span>${t('Ideas')}</span><span>${t('Help')}</span></div>
      <div class="welcome-card-post">
        <p><b>@0xdmme</b><span>${t('Team')}</span></p>
        <p>${t('What should we build next?')}</p>
        <p>${icon('vote')}128${icon('comment')}46</p>
      </div>
    </div>
    <dl class="welcome-parts">${parts
      .map(
        ([symbol, name, text]) =>
          `<div>${icon(symbol)}<dt>${name}</dt><dd>${text}</dd></div>`,
      )
      .join('')}</dl>
  </div>
</section>`;
}

function sealedSection(): string {
  return `<section class="welcome-section" data-welcome-part>
  <div class="welcome-private">
    <div>
      <h2>${t("Take it private. We can't read it.")}</h2>
      <p class="welcome-text">${t('Met someone in a community? Keep talking in a private chat or group.')} ${t('Your device seals each message before it leaves, and only the devices in the conversation can open it. Our server delivers the sealed copy. It still sees delivery details, such as when a message was sent.')}</p>
    </div>
    <div class="welcome-stage">${secretPing()}</div>
  </div>
  ${sealedExample()}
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
  const features: [WelcomeIcon, string, string][] = [
    [
      'accept',
      t('You decide who gets in'),
      t('Nobody can message you until you accept the request.'),
    ],
    [
      'people',
      t('Groups'),
      t('Up to 200 people, sealed like any private chat.'),
    ],
    [
      'once',
      t('View once'),
      t('Messages, photos and files that open a single time.'),
    ],
    [
      'status',
      t('Status'),
      t('Share with approved contacts. It disappears after 24 hours.'),
    ],
    [
      'voice',
      t('Voice, stickers and GIFs'),
      t('The everyday things, in private chats and groups.'),
    ],
    [
      'devices',
      t('All your devices'),
      t('Link a phone or computer with a QR code, and remove it any time.'),
    ],
  ];
  if (protectedMessaging)
    features.push([
      'key',
      t('Recovery code'),
      t(
        'Lost every device? Your wallet and a code only you hold bring your messages back.',
      ),
    ]);
  return `<section class="welcome-section welcome-inside" data-welcome-part>
  <h2>${t('Everything a good chat needs.')}</h2>
  <dl class="welcome-features">${features
    .map(
      ([symbol, name, text]) =>
        `<div><dt>${icon(symbol)}${name}</dt><dd>${text}</dd></div>`,
    )
    .join('')}</dl>
</section>`;
}

/** Two identities that never meet: contacts see one, the web sees the other. */
function identitySection(): string {
  return `<section class="welcome-section" data-welcome-part>
  <h2>${t('Public name, private wallet.')}</h2>
  <p class="welcome-text">${t('Post, reply and vote in open communities under an @handle. Your public profile never shows your wallet or your private name.')}</p>
  ${identityExample()}
</section>`;
}
