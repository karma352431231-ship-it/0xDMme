import type { AccountSession } from '../../src/shared/account/index.ts';
import { defaultPushPreferences } from '../../src/shared/daily/index.ts';
import { signedRecoveryCodeUpdate } from '../../src/shared/openmls-pilot/recovery-code.ts';
import type { CapsuleReference } from '../../src/shared/openmls-pilot/index.ts';
import { openSettingsWizard } from '../../src/client/account-settings/wizard.ts';
import { themes } from '../../src/client/appearance/index.ts';
import type { OpenMlsBindings } from '../../src/client/openmls-pilot/bindings.ts';
import { decodeRecoveryCode } from '../../src/client/openmls-pilot/recovery-code.ts';
import { RecoveryCodeSettings } from '../../src/client/openmls-pilot/recovery-code-settings.ts';

function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function waitFor<T>(get: () => T | null): Promise<T> {
  for (let attempt = 0; attempt < 120; attempt++) {
    const value = get();
    if (value) return value;
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Timed out waiting for the recovery code interface.');
}

function action(host: ParentNode, text: string): HTMLButtonElement {
  const button = [...host.querySelectorAll('button')].find(
    (candidate) => candidate.textContent === text,
  );
  expect(button, 'Expected recovery code action is missing.');
  return button;
}

async function finishPrivacy(signal: AbortSignal) {
  const settings = openSettingsWizard({
    initial: {
      settings: {
        version: 1,
        theme: themes[0].id,
        sound: false,
        externalMedia: false,
        push: { enabled: false, ...defaultPushPreferences },
      },
      privacy: {
        online: false,
        lastSeen: false,
        readReceipts: true,
        backupReminder: false,
      },
      discovery: 'invite',
    },
    stepLabel: 'Step 1 of 2 · Privacy settings',
    confirm: () => Promise.resolve([]),
    signal,
  });
  const privacy = await waitFor(() =>
    document.querySelector<HTMLDialogElement>('dialog[open]'),
  );
  expect(
    privacy.textContent?.includes('Step 1 of 2 · Privacy settings'),
    'Privacy must be shown first.',
  );
  privacy.querySelector<HTMLButtonElement>('[data-preset]')!.click();
  privacy.querySelector<HTMLFormElement>('form')!.requestSubmit();
  const close = await waitFor(() =>
    privacy.querySelector<HTMLButtonElement>(
      '[data-wizard-step="result"]:not([hidden]) [data-wizard-close]',
    ),
  );
  close.click();
  expect((await settings) === 'saved', 'Privacy settings did not finish.');
}

async function codeDialog(title: string) {
  const node = await waitFor(() =>
    document.querySelector<HTMLDialogElement>(
      `dialog[open][aria-label="${title}"]`,
    ),
  );
  const field = node.querySelector<HTMLInputElement>('input[readonly]');
  expect(
    field?.value && decodeRecoveryCode(field.value).length === 32,
    'The displayed recovery code must have 256 random bits.',
  );
  return { node, code: field.value };
}

function submitCode(node: HTMLDialogElement) {
  const submit = action(node, 'Save recovery code');
  expect(submit.disabled, 'Code save must wait for confirmation.');
  node.querySelector<HTMLInputElement>('input[type=checkbox]')!.click();
  expect(!submit.disabled, 'Acknowledging the backup must enable saving.');
  submit.click();
}

export async function verifyRecoveryCodeUi(runtime: OpenMlsBindings) {
  const session: AccountSession = {
    accountId: crypto.randomUUID(),
    deviceId: crypto.randomUUID(),
    ecosystem: 'evm',
    address: '0x0000000000000000000000000000000000000001',
    name: 'Synthetic recovery code account',
    deviceState: 'pending',
    historyAuthorized: false,
    expiresAt: new Date(Date.now() + 300_000).toISOString(),
    csrf: '0'.repeat(64),
    profileRevision: 0,
    walletConfirmed: true,
  };
  const lifecycle = new AbortController();
  const host = document.createElement('section');
  document.body.append(host);
  let current: CapsuleReference | null = null;
  const saved: CapsuleReference[] = [];
  let confirmations = 0;
  const settings = new RecoveryCodeSettings(
    {
      runtime: () => Promise.resolve(runtime),
      withSigner: (work) =>
        work({
          session,
          directory: 'a'.repeat(64),
          sign: () => Promise.resolve(btoa('\0'.repeat(64))),
        }),
      async operate(_authority, payload) {
        if (payload['operation'] === 'recovery-code-status') return { current };
        const update = await signedRecoveryCodeUpdate(payload['update']);
        expect(
          update.body.previous === (current?.id ?? null),
          'Code save must replace precisely the confirmed version.',
        );
        current = update.body.capsule.reference;
        saved.push(current);
        return { id: current.id };
      },
    },
    () => {
      confirmations++;
    },
  );
  settings.setSession(session);
  try {
    await exerciseLinkedSession({
      settings,
      session,
      confirmations: () => confirmations,
      signal: lifecycle.signal,
    });
    settings.setSession(session);
    settings.mount(host);
    await waitFor(() => host.querySelector<HTMLButtonElement>('button'));
    action(host, 'Set up recovery code');
    await finishPrivacy(lifecycle.signal);
    const setup = settings.afterPrivacy(session, lifecycle.signal);
    const first = await codeDialog('Step 2 of 2 · Save your recovery code');
    await exerciseRequiredCode(first);
    expect(
      saved.at(0) === undefined,
      'Displaying a code must leave recovery state unchanged.',
    );
    submitCode(first.node);
    expect(await setup, 'A saved code must complete the account setup.');
    await waitFor(() => {
      const button = host.querySelector<HTMLButtonElement>('button');
      return button?.textContent === 'Replace recovery code' ? button : null;
    });
    await exerciseWarning(host);
    expect(
      saved.length === 1,
      'Cancelling the warning must keep the current code.',
    );
    action(host, 'Replace recovery code').click();
    const warning = await waitFor(() =>
      document.querySelector<HTMLDialogElement>(
        'dialog[open][aria-label="Replace recovery code"]',
      ),
    );
    action(warning, 'Continue').click();
    const replacement = await codeDialog('Save your new recovery code');
    expect(
      replacement.code !== first.code,
      'Replacement must use fresh randomness.',
    );
    submitCode(replacement.node);
    await waitFor(() => saved[1] ?? null);
    expect(
      saved[0]?.identityKey === saved[1]?.identityKey &&
        saved[0]?.archiveKey === saved[1]?.archiveKey,
      'Replacement must preserve both messaging keys.',
    );
    await waitFor(() => (replacement.node.isConnected ? null : true));
    return {
      privacyThenCode: true,
      codeCannotBeSkipped: true,
      linkedDeviceConfirmsWalletFirst: true,
      warningBeforeReplacement: true,
      cancellationKeepsCode: true,
      replacementPreservesKeys: true,
    };
  } finally {
    lifecycle.abort();
    settings.setSession(null);
    host.remove();
  }
}

/** The first code has no way out: neither a button nor closing the window. */
async function exerciseRequiredCode(first: {
  node: HTMLDialogElement;
  code: string;
}) {
  const labels = [...first.node.querySelectorAll('button')].map(
    ({ textContent }) => textContent,
  );
  expect(
    labels.join() === 'Save recovery code',
    'The required code must not offer another action.',
  );
  for (let attempt = 0; attempt < 2; attempt++) {
    const cancel = new Event('cancel', { cancelable: true });
    first.node.dispatchEvent(cancel);
    expect(cancel.defaultPrevented, 'Escape must not skip the required code.');
    // Browsers and the phone back button may close a window regardless.
    first.node.close();
    await waitFor(() => (first.node.open ? true : null));
  }
  expect(
    first.node.querySelector<HTMLInputElement>('input[readonly]')?.value ===
      first.code,
    'Returning to the window must keep the code already shown.',
  );
}

/** A device linked by QR cannot create the code before it confirms the wallet. */
async function exerciseLinkedSession(input: {
  settings: RecoveryCodeSettings;
  session: AccountSession;
  confirmations: () => number;
  signal: AbortSignal;
}) {
  const { settings, confirmations, signal } = input;
  const linked = { ...input.session, walletConfirmed: false };
  settings.setSession(linked);
  const setup = settings.afterPrivacy(linked, signal);
  const notice = await waitFor(() =>
    document.querySelector<HTMLDialogElement>(
      'dialog[open][aria-label="Step 2 of 2 · Save your recovery code"]',
    ),
  );
  notice.close();
  await waitFor(() => (notice.open ? true : null));
  expect(confirmations() === 0, 'The wallet opened without a request.');
  action(notice, 'Confirm wallet').click();
  expect(!(await setup), 'The setup ended without a recovery code.');
  expect(confirmations() === 1, 'The wallet confirmation did not start.');
}

async function exerciseWarning(host: HTMLElement) {
  await waitFor(() => host.querySelector<HTMLButtonElement>('button'));
  action(host, 'Replace recovery code').click();
  const warning = document.querySelector<HTMLDialogElement>(
    'dialog[open][aria-label="Replace recovery code"]',
  );
  expect(
    warning?.textContent?.includes('replaces the previous one'),
    'Warning must open on the button press.',
  );
  expect(
    !warning?.querySelector('input'),
    'Warning must precede code generation.',
  );
  action(warning!, 'Cancel').click();
  await waitFor(() => {
    const button = action(host, 'Replace recovery code');
    return button.disabled ? null : button;
  });
}
