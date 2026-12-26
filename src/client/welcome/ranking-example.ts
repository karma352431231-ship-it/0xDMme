import { communityTopics } from '../../shared/community-classification/index.ts';
import { currentLanguage, t } from '../../shared/i18n/index.ts';
import { calmMotion, playWhileSeen } from './playback.ts';

/**
 * The opening's ranking is an example, labelled as one (owner, 25/12/2026):
 * the owner's five communities with made-up numbers. Sharki Classic has the
 * fewest followers and climbs from last to first on activity alone.
 */
const communities = [
  { name: 'Ni Hao cat', topic: 'meme', picture: 3, followers: 48_200 },
  { name: 'SkyNet', topic: 'ai', picture: 4, followers: 21_600 },
  { name: 'Rings', topic: 'tech', picture: 2, followers: 12_900 },
  { name: 'Cheese', topic: 'meme', picture: 0, followers: 9_400 },
  { name: 'Sharki Classic', topic: 'meme', picture: 1, followers: 1_300 },
] as const;

const climber = 'Sharki Classic';

/** People active in the week, one column per community above. */
const lastWeek = [430, 350, 300, 260, 80];
const steps = [
  [412, 365, 298, 241, 96],
  [418, 371, 334, 256, 188],
  [405, 374, 396, 262, 301],
  [401, 368, 389, 284, 382],
  [404, 361, 393, 337, 468],
  [409, 352, 387, 398, 547],
] as const;
export const rankingSteps = steps.length;

export interface Standing {
  name: string;
  followers: number;
  active: number;
  growth: number;
  place: number;
}
/** Every community at one step, in the fixed order of the rows. */
export function standings(step: number): Standing[] {
  const active = steps[Math.min(step, steps.length - 1)]!;
  return communities.map(({ name, followers }, index) => ({
    name,
    followers,
    active: active[index]!,
    growth: Math.round((active[index]! / lastWeek[index]! - 1) * 100),
    place: active.filter((other) => other > active[index]!).length,
  }));
}

export function communityPhoto(community: string): string {
  const { picture } = communities.find(({ name }) => name === community)!;
  return `<span class="welcome-rank-photo" data-picture="${picture}"><img src="/example-communities.webp" alt="" width="230" height="46"/></span>`;
}
/** The five photos alone, for the page's last section. */
export function communityPhotos(): string {
  return communities.map(({ name }) => communityPhoto(name)).join('');
}
function topicName(id: string): string {
  return t(communityTopics.find((topic) => topic.id === id)!.label);
}
export function rankingExample(): string {
  const compact = new Intl.NumberFormat(currentLanguage(), {
    notation: 'compact',
  });
  return `<div class="welcome-ranking" role="img" aria-label="${t('Example ranking: Sharki Classic has the fewest followers and climbs from last to first place because its people are the most active.')}" data-welcome-ranking>${communities
    .map(
      ({ name, topic, followers }) =>
        `<div class="welcome-rank-row" data-topic="${topic}"${name === climber ? ' data-star' : ''}><i></i><b></b>${communityPhoto(name)}<span class="welcome-rank-name"><strong>${name}</strong><small class="welcome-topic"><span>${topicName(topic)} · </span>${t('ranking.followers {0}', [compact.format(followers)])}</small></span><span class="welcome-rank-numbers"><strong></strong><small></small></span></div>`,
    )
    .join('')}</div>`;
}

const stepTime = 2200;
/** The last place is the point of the example, so it stays longer. */
const restTime = 6000;
const countTime = 900;

/** Runs the example while it can be seen, until `signal` ends it. */
export function playRankingExample(
  host: HTMLElement,
  signal: AbortSignal,
): void {
  const rows = [...host.children].map((row) => new Row(row as HTMLElement));
  const show = (step: number, animate: boolean) => {
    const table = standings(step);
    const most = Math.max(...table.map(({ active }) => active));
    rows.forEach((row, index) => row.show(table[index]!, { most, animate }));
  };
  const calm = calmMotion();
  show(calm ? steps.length - 1 : 0, false);
  if (calm) return;
  let step = 0;
  playWhileSeen(host, signal, {
    firstPause: stepTime,
    readable: () => true,
    step: () => {
      step = (step + 1) % steps.length;
      show(step, true);
      return step === steps.length - 1 ? restTime : stepTime;
    },
  });
  signal.addEventListener(
    'abort',
    () => {
      for (const row of rows) row.stop();
    },
    { once: true },
  );
}

class Row {
  private readonly node: HTMLElement;
  private active = 0;
  private place = 0;
  private counting = 0;
  constructor(node: HTMLElement) {
    this.node = node;
  }
  show(
    standing: Standing,
    { most, animate }: { most: number; animate: boolean },
  ): void {
    this.node.dataset['move'] =
      animate && standing.place < this.place ? 'up' : '';
    this.place = standing.place;
    this.node.style.setProperty('--place', String(standing.place));
    this.node.style.setProperty('--share', String(standing.active / most));
    this.part('b').textContent = String(standing.place + 1);
    const growth = this.part('.welcome-rank-numbers small');
    growth.dataset['trend'] = standing.growth < 0 ? 'down' : 'up';
    growth.textContent = `${standing.growth < 0 ? '▼' : '▲'} ${Math.abs(standing.growth)}%`;
    this.count(standing.active, animate);
  }
  stop(): void {
    cancelAnimationFrame(this.counting);
  }
  private count(target: number, animate: boolean): void {
    this.stop();
    const from = this.active,
      start = performance.now(),
      output = this.part('.welcome-rank-numbers strong');
    const draw = (now: number) => {
      const done = animate ? Math.min(1, (now - start) / countTime) : 1;
      this.active = Math.round(from + (target - from) * done);
      output.textContent = t('{0} active', [this.active]);
      if (done < 1) this.counting = requestAnimationFrame(draw);
    };
    draw(start);
  }
  private part(selector: string): HTMLElement {
    return this.node.querySelector<HTMLElement>(selector)!;
  }
}
