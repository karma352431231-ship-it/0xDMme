import { t } from '../../shared/i18n/index.ts';
import { settingsGlyph } from '../settings-ui/index.ts';
import { appTopics } from './topics.ts';
import type { AppTopic } from './topics.ts';

/**
 * The "About the app" reading list: how the app protects chats, its privacy
 * policy, terms and help, each opening under its own row. Authored text only;
 * no account, message or server value enters this markup.
 */
export function appInformationMarkup(): string {
  return `<section class="set-group about-topics"><div class="set-card">${appTopics().map(topicMarkup).join('')}</div></section>
<p class="about-footer"><span>© 2026 0xDMme</span><a href="/licenses.html">${t('Open-source licenses')}</a></p>`;
}

function topicMarkup(topic: AppTopic): string {
  return `<details class="about-topic" name="about-topic" data-about-topic="${topic.id}"><summary class="set-row"><span class="set-main"><span class="set-tile">${settingsGlyph(topic.icon)}</span><span class="set-text"><span class="set-label">${topic.label}</span></span></span><svg class="about-chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg></summary><div class="about-text">${topic.parts
    .map(
      (part) =>
        `<h3>${part.title}</h3>${
          part.points.length === 1
            ? `<p>${part.points[0]!}</p>`
            : `<ul>${part.points.map((point) => `<li>${point}</li>`).join('')}</ul>`
        }`,
    )
    .join('')}</div></details>`;
}
