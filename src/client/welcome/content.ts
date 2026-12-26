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
${sealedSection(protectedMessaging)}
${protectedMessaging ? quantumSection() : ''}
<section class="welcome-section welcome-closing" data-welcome-part>
  <h2>${t('Bring your community.')}</h2>
  <p class="welcome-text">${t('Creating one is free.')}</p>
  <a class="welcome-browse" data-strong href="#communities?view=create">${t('Create community')}</a>
  <div class="welcome-stage welcome-crowd" aria-hidden="true">${communityPhotos()}${cheeringPing()}</div>
</section>`;
}

function heroSection(protectedMessaging: boolean): string {
  return `<section class="welcome-hero">
  <div class="welcome-lead">
    <div data-welcome-part>
      <h2 class="welcome-title">${t('Active communities deserve the spotlight.')}</h2>
      <p class="welcome-intro">${t('X never cared about communities. Here, the active ones climb the ranking and get discovered.')}</p>
    </div>
    <div class="welcome-actions">
      <div class="welcome-sign-in" data-welcome-sign-in></div>
      <a class="welcome-browse" data-welcome-part href="#communities">${t('Explore communities')}</a>
    </div>
    <p class="welcome-also" data-welcome-part>${
      protectedMessaging
        ? t('Private chats included, with post-quantum encryption.')
        : t('Private chats included, end-to-end encrypted.')
    }</p>
  </div>
  <div class="welcome-stage welcome-podium" data-welcome-part>
    ${wavingPing()}
    <div class="welcome-board">
      <p class="welcome-board-head"><strong>${t('Trending communities')}</strong><span>${t('Example')}</span></p>
      ${rankingExample()}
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
  <h2>${t("You can't buy a spot here.")}</h2>
  <p class="welcome-text">${t('A small, lively community can pass a huge, quiet one.')}</p>
  <ul aria-label="${t('What moves a community up')}">${signals.map(([symbol, signal]) => `<li>${icon(symbol)}${signal}</li>`).join('')}</ul>
</section>`;
}

/** The app's own community stands in for the visitor's. */
function homeSection(): string {
  const parts: [WelcomeIcon, string, string][] = [
    [
      'page',
      t('A page of its own'),
      t('Name, photo, banner and a short link.'),
    ],
    [
      'discover',
      t('Found by new people'),
      t("Posts reach people who don't follow you yet."),
    ],
    ['door', t('Open doors'), t('Anyone can post without asking to join.')],
    [
      'shield',
      t('Your team, your rules'),
      t('Moderators, badges and post tags.'),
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

/** Everything about private chats stays together, so it never reads as a
 * feature of communities. */
function sealedSection(protectedMessaging: boolean): string {
  return `<section class="welcome-section" data-welcome-part>
  <div class="welcome-private">
    <div>
      <h2>${t("Take it private. We can't read it.")}</h2>
      <p class="welcome-text">${t('Your device seals each message, and only the devices in the chat can open it.')}</p>
    </div>
    <div class="welcome-stage">${secretPing()}</div>
  </div>
  ${sealedExample()}
  ${chatFeatures(protectedMessaging)}
</section>`;
}

function quantumSection(): string {
  return `<section class="welcome-section welcome-quantum" data-welcome-part data-welcome-quantum>
  <div class="welcome-stage">${guardingPing()}</div>
  <div>
    <h2>${t('Ready before quantum computers are.')}</h2>
    <p class="welcome-text">${t('Every private message has two protections together. Someone would have to break both.')}</p>
    <dl class="welcome-keys">
      <div><dt>X25519</dt><dd>${t('Trusted across the internet today')}</dd></div>
      <div><dt>ML-KEM-768</dt><dd>${t('Designed to resist quantum attacks')}</dd></div>
    </dl>
  </div>
</section>`;
}

function chatFeatures(protectedMessaging: boolean): string {
  const features: [WelcomeIcon, string, string][] = [
    [
      'accept',
      t('You decide who gets in'),
      t('Nobody can message you until you accept.'),
    ],
    ['people', t('Groups'), t('Up to 200 people.')],
    ['once', t('View once'), t('Messages and photos that open a single time.')],
    ['status', t('Status'), t('Gone after 24 hours.')],
    ['voice', t('Voice, stickers and GIFs'), t('In every chat and group.')],
    ['devices', t('All your devices'), t('Link them with a QR code.')],
  ];
  if (protectedMessaging)
    features.push([
      'key',
      t('Recovery code'),
      t('Get your messages back if you lose every device.'),
    ]);
  return `<h3>${t('Everything a private chat needs.')}</h3>
  <dl class="welcome-features">${features
    .map(
      ([symbol, name, text]) =>
        `<div>${icon(symbol)}<dt>${name}</dt><dd>${text}</dd></div>`,
    )
    .join('')}</dl>`;
}

/** Two identities that never meet: contacts see one, the web sees the other. */
function identitySection(): string {
  return `<section class="welcome-section" data-welcome-part>
  <h2>${t('Public name, private wallet.')}</h2>
  <p class="welcome-text">${t('Communities know your @handle. Your name and wallet stay in your private chats.')}</p>
  ${identityExample()}
</section>`;
}
