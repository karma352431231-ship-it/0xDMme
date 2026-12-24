import { transferLinkedEphemeralPage } from './ephemeral-link-history.ts';
import type { LinkedEphemeralKind } from '../../shared/openmls-pilot/ephemeral-link.ts';
import { transferLinkedHandlePage } from './handle-link-history.ts';
import { transferLinkedGroupPage } from './group-link-history.ts';
import {
  AccountError,
  base64,
  encode,
  object,
} from '../../shared/account/index.ts';
import { digest, eventHash } from '../../shared/devices/index.ts';
import {
  archiveAccess,
  archiveAccessStatement,
  pilotArchiveKeyBytes,
} from '../../shared/openmls-pilot/archive-access.ts';
import { verifyDeviceProofs } from '../../shared/openmls-pilot/device-binding.ts';
import { encodedArchive } from '../../shared/openmls-pilot/index.ts';
import {
  protectedArchiveHash,
  protectedDeliveryHash,
  protectedManifest,
} from '../../shared/openmls-pilot/protected-delivery.ts';
import {
  linkHistoryGrant,
  linkHistoryStatement,
} from '../../shared/openmls-pilot/link-history.ts';
import type { LinkHistoryGrant } from '../../shared/openmls-pilot/link-history.ts';
import type { VaultAuthority } from '../vault-authority/index.ts';
import { withArchiveSeed } from './archive-key-store.ts';
import { rewrapLinkedArchive } from './archive.ts';
import type { SourceTurn, Destination } from './link-history-types.ts';
import type { ConversationPort } from './conversation-authority.ts';
import type { PilotConversations } from './conversations.ts';
import { openPilotDevice } from './device-custody.ts';
import { storedRecoveryMaterial } from './recovery-material-store.ts';
import { eraseRecoveryMaterial } from './recovery.ts';
import { decodePilotArchive } from './transport.ts';

const ephemeralKinds = [
  'private-once',
  'group-once',
  'public-once',
  'status',
] as const;

function linkedTargets(authority: VaultAuthority): string[] {
  const { deviceId } = authority.session;
  const active = new Set(authority.events.at(-1)?.devices.map(({ id }) => id));
  const targets = new Set<string>();
  authority.events.forEach((event, index) => {
    if (event.kind !== 'link' || event.signer !== deviceId) return;
    const previous = new Set(
      authority.events[index - 1]?.devices.map(({ id }) => id),
    );
    for (const { id } of event.devices)
      if (!previous.has(id) && active.has(id)) targets.add(id);
  });
  return [...targets];
}
function linkedDevice(authority: VaultAuthority): boolean {
  const device = authority.session.deviceId;
  return (
    authority.events.find((event) =>
      event.devices.some(({ id }) => id === device),
    )?.kind === 'link'
  );
}
async function linkedArchive(turn: SourceTurn, value: unknown) {
  const raw = object(value),
    manifest = protectedManifest(raw['manifest']);
  const messageHash = await protectedDeliveryHash(manifest);
  const { scope } = manifest,
    local = turn.authority.session;
  if (
    raw['id'] !== scope.id ||
    raw['hash'] !== messageHash ||
    ![scope.senderAccount, scope.recipientAccount].includes(local.accountId)
  )
    throw new Error('Linked history message scope differs.');
  const archive = encodedArchive(raw['archive'], scope);
  if (
    !('version' in archive) ||
    manifest.archiveHash !== (await protectedArchiveHash(archive))
  )
    throw new Error('Linked history archive differs.');
  return { raw, manifest, messageHash, scope, archive };
}
async function prepareGrant(
  turn: SourceTurn,
  destination: Destination,
  value: unknown,
): Promise<LinkHistoryGrant | undefined> {
  const { raw, messageHash, scope, archive } = await linkedArchive(turn, value);
  const local = turn.authority.session;
  const sourceEnvelope =
    typeof raw['envelope'] === 'string'
      ? base64(raw['envelope'], 2048)
      : undefined;
  const seed = sourceEnvelope ? turn.seed : turn.root;
  if (!seed) return;
  const target = destination.access.body;
  const envelope = encode(
    await rewrapLinkedArchive({
      runtime: turn.runtime,
      record: decodePilotArchive(scope, archive),
      source: local,
      seed,
      ...(sourceEnvelope ? { envelope: sourceEnvelope } : {}),
      linked: raw['link_proof'] !== null && raw['link_proof'] !== undefined,
      target,
      targetKey: base64(target.archiveKey, pilotArchiveKeyBytes),
    }),
  );
  const body = {
    accountId: local.accountId,
    sourceDevice: local.deviceId,
    targetDevice: target.deviceId,
    linkDirectory: destination.linkDirectory,
    message: scope.id,
    messageHash,
    keyHash: await digest(target.archiveKey),
    envelopeHash: await digest(envelope),
  };
  return linkHistoryGrant({
    body,
    envelope,
    signature: encode(turn.device.sign_statement(linkHistoryStatement(body))),
  });
}

/** One page per target per turn, resumable via persisted accepted grants. */
export class PilotLinkHistory {
  private readonly port: ConversationPort;
  private readonly devices: Pick<PilotConversations, 'activate'>;
  private readonly cursors = new Map<string, string>();
  private readonly groupCursors = new Map<string, string | null>();
  private readonly handleCursors = new Map<string, string | null>();
  private readonly ephemeralCursors = new Map<string, string | null>();
  private readonly completed = new Map<string, number>();
  private nextTarget = 0;
  constructor(
    port: ConversationPort,
    devices: Pick<PilotConversations, 'activate'>,
  ) {
    this.port = port;
    this.devices = devices;
  }
  clear(): void {
    this.cursors.clear();
    this.groupCursors.clear();
    this.handleCursors.clear();
    this.ephemeralCursors.clear();
    this.completed.clear();
    this.nextTarget = 0;
  }
  async sync(authority: VaultAuthority, signal: AbortSignal): Promise<void> {
    const targets = linkedTargets(authority);
    if (!targets.length && !linkedDevice(authority)) return;
    await this.devices.activate(authority, signal);
    if (!targets.length) return;
    const runtime = await this.port.runtime(),
      local = authority.session,
      device = await openPilotDevice(runtime, local);
    const material = await storedRecoveryMaterial(local);
    try {
      await withArchiveSeed(local, async (seed) => {
        const turn = {
          authority,
          runtime,
          device,
          seed,
          root: material?.seed ?? null,
          signal,
        };
        await this.transferTargets(turn, targets);
      });
    } finally {
      device.free();
      if (material) eraseRecoveryMaterial(material);
    }
  }
  private async transferTargets(turn: SourceTurn, targets: string[]) {
    // Rotate the work budget so a slow or temporarily unavailable device
    // cannot prevent another authorized target from receiving its history.
    const failures: unknown[] = [];
    for (let count = 0; count < Math.min(4, targets.length); count++) {
      turn.signal.throwIfAborted();
      const id = targets[this.nextTarget % targets.length]!;
      this.nextTarget = (this.nextTarget + 1) % targets.length;
      try {
        await this.transferPage(turn, id);
      } catch (error: unknown) {
        failures.push(error);
      }
    }
    if (failures.length) throw failures[0];
  }
  private revisitCompleted(id: string): void {
    const completed = this.completed.get(id);
    if (completed === undefined || Date.now() - completed < 60_000) return;
    if (this.groupCursors.get(id) === null) this.groupCursors.delete(id);
    if (this.handleCursors.get(id) === null) this.handleCursors.delete(id);
    for (const kind of ephemeralKinds) {
      const cursor = `${id}:${kind}`;
      if (this.ephemeralCursors.get(cursor) === null)
        this.ephemeralCursors.delete(cursor);
    }
    this.completed.delete(id);
  }
  private recordCompletion(id: string): void {
    if (
      !this.completed.has(id) &&
      (this.groupCursors.get(id) === null ||
        this.handleCursors.get(id) === null ||
        ephemeralKinds.some(
          (kind) => this.ephemeralCursors.get(`${id}:${kind}`) === null,
        ))
    )
      this.completed.set(id, Date.now());
  }
  private request(
    turn: SourceTurn,
    device: string,
    fields: Record<string, unknown>,
  ) {
    return this.port.request(
      turn.authority,
      { device, directory: turn.authority.directory, ...fields },
      turn.signal,
    );
  }
  private async destination(
    turn: SourceTurn,
    device: string,
  ): Promise<Destination | null> {
    const raw = await this.request(turn, device, {
      operation: 'protected-link-material',
    }).catch((error: unknown) => {
      if (error instanceof AccountError && error.status === 404) return null;
      throw error;
    });
    if (raw === null) return null;
    const data = object(raw),
      access = archiveAccess(data['access']);
    const current = turn.authority.events.at(-1);
    const link = turn.authority.events.find((event) =>
      event.devices.some(({ id }) => id === device),
    );
    if (
      !current ||
      !link ||
      link.kind !== 'link' ||
      link.signer !== turn.authority.session.deviceId ||
      access.body.accountId !== turn.authority.session.accountId ||
      access.body.deviceId !== device ||
      (await eventHash(link)) !== data['linkDirectory']
    )
      throw new Error('Linked history destination differs.');
    await verifyDeviceProofs(
      access,
      current,
      turn.runtime.verify_identity_signature,
      await archiveAccessStatement(access.body),
    );
    return { access, linkDirectory: await eventHash(link) };
  }
  private async transferPage(turn: SourceTurn, id: string) {
    const destination = await this.destination(turn, id);
    if (!destination) return;
    this.revisitCompleted(id);
    const actions = [
      () => this.transferDirect(turn, id, destination),
      () => this.transferGroup(turn, id, destination),
      () => this.transferHandle(turn, id, destination),
      ...ephemeralKinds.map(
        (kind) => () => this.transferEphemeral(turn, destination, kind),
      ),
    ];
    const failures: unknown[] = [];
    for (const action of actions) {
      turn.signal.throwIfAborted();
      try {
        await action();
      } catch (error: unknown) {
        failures.push(error);
      }
    }
    this.recordCompletion(id);
    if (failures.length) throw failures[0];
  }
  private async transferEphemeral(
    turn: SourceTurn,
    destination: Destination,
    kind: LinkedEphemeralKind,
  ) {
    const id = `${destination.access.body.deviceId}:${kind}`;
    if (this.ephemeralCursors.get(id) === null) return;
    const next = await transferLinkedEphemeralPage(turn, destination, {
      kind,
      after: this.ephemeralCursors.get(id) ?? null,
      request: (fields) =>
        this.port.request(
          turn.authority,
          { directory: turn.authority.directory, ...fields },
          turn.signal,
        ),
    });
    if (next !== undefined) this.ephemeralCursors.set(id, next);
  }
  private async transferGroup(
    turn: SourceTurn,
    id: string,
    destination: Destination,
  ) {
    if (this.groupCursors.get(id) === null) return;
    const next = await transferLinkedGroupPage(turn, destination, {
      after: this.groupCursors.get(id) ?? null,
      request: (fields) =>
        this.port.request(
          turn.authority,
          { directory: turn.authority.directory, ...fields },
          turn.signal,
        ),
    });
    this.groupCursors.set(id, next);
  }
  private async transferHandle(
    turn: SourceTurn,
    id: string,
    destination: Destination,
  ) {
    if (this.handleCursors.get(id) === null) return;
    const next = await transferLinkedHandlePage(turn, destination, {
      after: this.handleCursors.get(id) ?? '0',
      request: (fields) =>
        this.port.request(
          turn.authority,
          { directory: turn.authority.directory, ...fields },
          turn.signal,
        ),
    });
    if (next !== undefined) this.handleCursors.set(id, next);
  }
  private async transferDirect(
    turn: SourceTurn,
    id: string,
    destination: Destination,
  ) {
    const after = this.cursors.get(id) ?? '0';
    const page = object(
      await this.request(turn, id, { operation: 'protected-link-page', after }),
    );
    if (!Array.isArray(page['items']) || page['items'].length > 16)
      throw new Error('Invalid linked history page.');
    const grants = [];
    for (const row of page['items']) {
      const grant = await prepareGrant(turn, destination, row);
      if (grant) grants.push(grant);
    }
    if (grants.length) {
      const result = object(
        await this.request(turn, id, {
          operation: 'protected-link-publish',
          grants,
        }),
      );
      if (result['status'] !== 'saved')
        throw new Error('Linked history was not accepted.');
    }
    const next = nextDirectCursor(page['next'], after);
    if (next === null) this.cursors.delete(id);
    else this.cursors.set(id, next);
  }
}

function nextDirectCursor(value: unknown, after: string): string | null {
  if (value === null) return null;
  if (
    typeof value !== 'string' ||
    !/^\d{1,16}$/u.test(value) ||
    BigInt(value) <= BigInt(after)
  )
    throw new Error('Linked history cursor differs.');
  return value;
}
