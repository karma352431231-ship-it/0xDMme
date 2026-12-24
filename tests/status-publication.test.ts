import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AccountError, encode } from '../src/shared/account/index.ts';
import { digest } from '../src/shared/devices/index.ts';
import { pilotSignatureBytes } from '../src/shared/openmls-pilot/index.ts';
import {
  statusAudienceHead,
  statusEnvelope,
} from '../src/shared/status/index.ts';
import type { StatusEnvelope } from '../src/shared/status/index.ts';
import { ProtectedStatusEncryption } from '../src/client/openmls-pilot/index.ts';
import type { PilotStatus } from '../src/client/openmls-pilot/index.ts';
import type { PeerIdentity } from '../src/client/peer-identity/index.ts';
import { StatusPublication } from '../src/client/status/publication.ts';
import type { VaultAuthority } from '../src/client/vault-authority/index.ts';

const author = crypto.randomUUID();
const contact = crypto.randomUUID();
const device = crypto.randomUUID();
const story = crypto.randomUUID();

const hash = 'a'.repeat(64);

function sealed(accountId: string, count: number): StatusEnvelope {
  const bytes = (length: number) => encode(new Uint8Array(length).fill(count));
  return statusEnvelope({
    version: 2,
    id: story,
    author,
    deviceId: device,
    directory: hash,
    authorityRevision: 1,
    contentHash: hash,
    recipient: {
      accountId,
      directory: hash,
      authorityRevision: 1,
      grants: {
        accountId,
        grants: [
          { accountId, deviceId: null, keyHash: hash, envelope: bytes(64) },
        ],
      },
    },
    signature: bytes(64),
    pqSignature: bytes(pilotSignatureBytes),
  });
}

/** Every sealing is distinct, as with real randomness. */
function sealing() {
  let count = 0;
  const encryption = Object.assign(
    Object.create(ProtectedStatusEncryption.prototype) as object,
    {
      recipient: ({ material }: { material: { accountId: string } }) =>
        Promise.resolve(sealed(material.accountId, ++count)),
      publish: () => Promise.resolve({ version: 2 }),
      close: () => undefined,
    },
  );
  return {
    pilot: {
      create: () => Promise.resolve(encryption),
    } as unknown as PilotStatus,
    count: () => count,
  };
}

async function publication(refusals: () => Error | null) {
  const head = await digest('synthetic directory');
  const pages: StatusEnvelope[][] = [];
  let last: string | null = null;
  const { pilot, count } = sealing();
  const input = {
    authority: { session: { accountId: author } } as unknown as VaultAuthority,
    identities: {
      verify: ({ events }: { events: unknown[] }) => Promise.resolve(events),
    } as unknown as PeerIdentity,
    async api(operation: string, payload: Record<string, unknown>) {
      switch (operation) {
        case 'status-begin':
          return { state: 'draft' };
        case 'status-recipient-directory': {
          const accounts = payload['accounts'] as { accountId: string }[];
          return {
            directories: accounts.map(({ accountId }) => ({
              accountId,
              head,
              revision: 1,
              events: [{}],
            })),
            recovery: accounts.map(({ accountId }) => ({ accountId })),
          };
        }
        case 'status-contacts':
          return { accounts: [contact], next: null };
        case 'status-recipients': {
          const envelopes = payload['envelopes'] as StatusEnvelope[];
          if (envelopes[0]?.recipient.accountId === contact) {
            const refusal = refusals();
            if (refusal) throw refusal;
          }
          last = await statusAudienceHead(last, envelopes);
          pages.push(envelopes);
          return { head: last };
        }
        case 'status-ready':
          return { head: last, publishedAt: 1 };
        default:
          return { status: 'published' };
      }
    },
  };
  const draft = await StatusPublication.create({
    authority: input.authority,
    text: 'Synthetic story',
    selection: null,
    excluded: new Set(),
    pilot,
  });
  return { draft, input, pages, count };
}

const stale = () =>
  new AccountError(409, 'Recipient changed.', 'stale-send-material');

await test('a contact whose device becomes ready meanwhile is sealed again without repeating accepted pages', async () => {
  const waiting = [stale()];
  const { draft, input, pages, count } = await publication(
    () => waiting.shift() ?? null,
  );
  await draft.publish(input);
  assert.deepEqual(
    pages.map((page) => page.map(({ recipient }) => recipient.accountId)),
    [[author], [contact]],
  );
  assert.equal(count(), 3, 'Only the refused recipient was sealed twice.');
});

await test('a repeated refusal ends the attempt, and other failures keep the exact page', async () => {
  const refused = await publication(stale);
  await assert.rejects(refused.draft.publish(refused.input), {
    code: 'stale-send-material',
  });
  assert.equal(refused.count(), 3);

  const offline = [new Error('Connection lost.')];
  const interrupted = await publication(() => offline.shift() ?? null);
  await assert.rejects(interrupted.draft.publish(interrupted.input));
  await interrupted.draft.publish(interrupted.input);
  assert.equal(interrupted.count(), 2, 'The signed page was reused.');
});
