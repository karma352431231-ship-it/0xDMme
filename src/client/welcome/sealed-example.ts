import { t } from '../../shared/i18n/index.ts';
import { icon } from './icons.ts';
import { calmMotion, playWhileSeen } from './playback.ts';

/** The same three messages, as people read them and as the server keeps them. */
export function sealedExample(): string {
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
  return `<div class="welcome-sealed" role="group" aria-label="${t('Example conversation')}" data-welcome-sealed>
    <p class="welcome-sealed-head">${icon('devices')}${t('On your devices')}</p>
    <p class="welcome-sealed-head">${icon('server')}${t('On our server')}</p>
    ${rows
      .map(
        (row) =>
          `<p class="welcome-bubble" data-side="${row.side}"><span>${row.content}</span></p><p class="welcome-stored" aria-label="${t('Unreadable data')}">${icon('server')}<span>${row.stored}</span></p>`,
      )
      .join('')}
    <span class="welcome-seal" aria-hidden="true">${icon('lock')}</span>
  </div>`;
}

const travelTime = 700;
const writeTime = 900;
const betweenMessages = 1100;
/** The finished conversation stays long enough to compare both sides. */
const restTime = 7000;

/** One message, from the device that seals it to the one that opens it. */
interface Message {
  incoming: boolean;
  bubble: HTMLElement;
  stored: HTMLElement;
  code: string;
}

/**
 * Plays the conversation. The seal always closes on a device: the server only
 * ever receives unreadable data, so a message we send appears here first and
 * one we receive appears there first.
 */
export function playSealedExample(
  host: HTMLElement,
  signal: AbortSignal,
): void {
  if (calmMotion()) return;
  const seal = host.querySelector<HTMLElement>('.welcome-seal')!;
  const stored = host.querySelectorAll<HTMLElement>('.welcome-stored > span');
  const messages = [
    ...host.querySelectorAll<HTMLElement>('.welcome-bubble'),
  ].map((row, index): Message => ({
    incoming: row.dataset['side'] === 'in',
    bubble: row.firstElementChild as HTMLElement,
    stored: stored[index]!,
    code: stored[index]!.textContent,
  }));
  const hide = (hidden: boolean) => {
    for (const { bubble, stored: code } of messages)
      for (const node of [bubble, code])
        node.toggleAttribute('data-out', hidden);
  };
  hide(true);
  signal.addEventListener(
    'abort',
    () => {
      hide(false);
      // A code cut short is written out, so another run starts from it.
      for (const { stored: node, code } of messages) node.textContent = code;
    },
    { once: true },
  );
  let next = 0;
  playWhileSeen(host, signal, {
    firstPause: 500,
    // A half-told conversation always finishes, even under the pointer.
    readable: () => next === messages.length,
    step: () => {
      const message = messages[next];
      if (!message) {
        hide(true);
        next = 0;
        return 700;
      }
      void deliver(message, seal, signal);
      next++;
      return (
        travelTime +
        writeTime +
        (next === messages.length ? restTime : betweenMessages)
      );
    },
  });
}

async function deliver(
  message: Message,
  seal: HTMLElement,
  signal: AbortSignal,
): Promise<void> {
  const { bubble, stored, incoming } = message;
  const write = () => writeCode(stored, message.code, signal);
  const appear = () => bubble.removeAttribute('data-out');
  if (incoming) await write();
  else appear();
  if (signal.aborted) return;
  await travel(seal, incoming ? [stored, bubble] : [bubble, stored]);
  if (signal.aborted) return;
  if (incoming) appear();
  else await write();
}

/** The lock crosses from one side to the other, wherever the layout puts them. */
async function travel(
  seal: HTMLElement,
  [from, to]: [HTMLElement, HTMLElement],
): Promise<void> {
  const origin = seal.offsetParent?.getBoundingClientRect();
  if (!origin) return;
  const at = (node: HTMLElement): string => {
    const box = node.getBoundingClientRect(),
      // Beside a message on its right end; at the start of the stored data.
      x = node.closest('.welcome-bubble') ? box.right : box.left;
    return `translate(${x - origin.left}px, ${box.top + box.height / 2 - origin.top}px) translate(-50%, -50%)`;
  };
  const start = at(from),
    end = at(to);
  await seal
    .animate(
      [
        { transform: `${start} scale(0.4)`, opacity: 0 },
        { transform: `${start} scale(1)`, opacity: 1, offset: 0.25 },
        { transform: `${end} scale(1)`, opacity: 1, offset: 0.85 },
        { transform: `${end} scale(0.4)`, opacity: 0 },
      ],
      { duration: travelTime, easing: 'ease-in-out' },
    )
    // Leaving the page cancels the animation; there is nothing left to show.
    .finished.catch(() => undefined);
}

/** Random digits settle into the stored data, left to right. */
function writeCode(
  node: HTMLElement,
  code: string,
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve) => {
    const start = performance.now();
    node.removeAttribute('data-out');
    node.setAttribute('data-writing', '');
    const draw = (now: number) => {
      const done = signal.aborted ? 1 : Math.min(1, (now - start) / writeTime),
        settled = Math.floor(code.length * done);
      node.textContent =
        code.slice(0, settled) + code.slice(settled).replace(/\w/gu, digit);
      if (done < 1) {
        requestAnimationFrame(draw);
        return;
      }
      node.removeAttribute('data-writing');
      resolve();
    };
    draw(start);
  });
}
/** Decoration only: nothing secret is made from these digits. */
const digit = (): string => Math.floor(Math.random() * 16).toString(16);
