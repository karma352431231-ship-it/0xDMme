import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { object } from '../../src/shared/account/index.ts';

const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

async function remotePort(
  profile: string,
  signal: AbortSignal,
): Promise<string> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const location = await readFile(
      join(profile, 'DevToolsActivePort'),
      'utf8',
    ).catch(() => '');
    const port = location.split('\n')[0];
    if (port && /^\d{1,5}$/u.test(port)) return port;
    await delay(100, undefined, { signal });
  }
  throw new Error('The isolated Chrome instance did not become available.');
}

function send(
  socket: WebSocket,
  method: string,
  params: Record<string, unknown>,
  signal: AbortSignal,
): Promise<unknown> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const listening = new AbortController();
    const lifecycle = AbortSignal.any([signal, listening.signal]);
    signal.addEventListener(
      'abort',
      () => reject(new Error('Chrome fixture timed out.')),
      { once: true, signal: listening.signal },
    );
    socket.addEventListener(
      'message',
      ({ data }) => {
        const value = object(JSON.parse(String(data)) as unknown);
        if (value['id'] !== 1) return;
        listening.abort();
        if (value['error'])
          reject(new Error('Chrome refused a fixture command.'));
        else resolve(value['result']);
      },
      { signal: lifecycle },
    );
    socket.send(JSON.stringify({ id: 1, method, params }));
  });
}

async function report(
  port: string,
  target: string,
  signal: AbortSignal,
): Promise<unknown> {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, {
    signal,
  });
  const entries: unknown = await response.json();
  assert.ok(Array.isArray(entries));
  const tab = entries.map(object).find((item) => item['type'] === 'page');
  const address = new URL(String(tab?.['webSocketDebuggerUrl']));
  assert.equal(address.host, `127.0.0.1:${port}`);
  const socket = new WebSocket(address);
  try {
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener('open', () => resolve(), { once: true, signal });
      socket.addEventListener(
        'error',
        () => reject(new Error('Chrome fixture connection failed.')),
        { once: true, signal },
      );
      signal.addEventListener(
        'abort',
        () => reject(new Error('Chrome fixture timed out.')),
        { once: true },
      );
    });
    await send(socket, 'Page.navigate', { url: target }, signal);
    for (;;) {
      await delay(200, undefined, { signal });
      const value = object(
        await send(
          socket,
          'Runtime.evaluate',
          {
            expression: `(() => { const output = document.querySelector('output'); return output?.dataset.status ? { status: output.dataset.status, text: output.textContent } : null; })()`,
            returnByValue: true,
          },
          signal,
        ),
      );
      const result = object(value['result'])['value'];
      if (!result) continue;
      const resultFields = object(result);
      assert.equal(
        resultFields['status'],
        'passed',
        String(resultFields['text']),
      );
      return JSON.parse(String(resultFields['text'])) as unknown;
    }
  } finally {
    socket.close();
  }
}

export async function runOpenMlsChrome(target: string): Promise<unknown> {
  const profile = await mkdtemp(join(tmpdir(), '0xdmme-openmls-chrome-'));
  const signal = AbortSignal.timeout(120_000);
  const child = spawn(
    process.env['OPENMLS_CHROME_PATH'] ?? chrome,
    [
      '--headless',
      '--no-first-run',
      '--disable-background-networking',
      '--no-proxy-server',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      'about:blank',
    ],
    { stdio: 'ignore' },
  );
  const closed = new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', () => resolve());
  });
  try {
    return await Promise.race([
      remotePort(profile, signal).then((port) => report(port, target, signal)),
      closed.then(() => {
        throw new Error(
          'The isolated Chrome instance closed before reporting.',
        );
      }),
    ]);
  } finally {
    child.kill();
    await closed.catch(() => undefined);
    await rm(profile, { recursive: true, force: true, maxRetries: 3 });
  }
}
