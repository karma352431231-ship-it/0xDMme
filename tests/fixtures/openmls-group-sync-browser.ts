import {
  AccountError,
  base64,
  encode,
} from '../../src/shared/account/index.ts';
import type { AccountSession } from '../../src/shared/account/index.ts';
import { partLimit } from '../../src/shared/attachments/index.ts';
import { digest, eventHash, sign } from '../../src/shared/devices/index.ts';
import {
  groupEventHash,
  groupEventProof,
} from '../../src/shared/groups/index.ts';
import type { GroupEvent } from '../../src/shared/groups/index.ts';
import { groupTreeContext } from '../../src/shared/openmls-pilot/group-tree.ts';
import { groupAudienceCut } from '../../src/shared/openmls-pilot/group-material.ts';
import {
  groupStageId,
  groupStageProof,
  stageObjectRef,
  stageObjectName,
} from '../../src/shared/openmls-pilot/group-stage.ts';
import type { StageObjectName } from '../../src/shared/openmls-pilot/group-stage.ts';
import type { PilotDeviceBinding } from '../../src/shared/openmls-pilot/device-binding.ts';
import { bindPilotDevice } from '../../src/client/openmls-pilot/device-binding.ts';
import { advanceGroupAdmission } from '../../src/client/openmls-pilot/group-session-publication.ts';
import type { Bytes } from '../../src/client/openmls-pilot/bindings.ts';
import {
  createIdentity,
  createRecovery,
  newSecret,
} from '../../src/client/device-keys/index.ts';
import {
  freshKeyring,
  prepareEvent,
} from '../../src/client/device-operations/index.ts';
import type { OpenMlsBindings } from '../../src/client/openmls-pilot/bindings.ts';
import { openPilotDevice } from '../../src/client/openmls-pilot/device-custody.ts';
import {
  knownPilotPackages,
  prepareOfferedPackages,
} from '../../src/client/openmls-pilot/device-package-pool.ts';
import { prepareGroupMembershipChange } from '../../src/client/openmls-pilot/group-membership.ts';
import { bindPilotArchive } from '../../src/client/openmls-pilot/protected-delivery.ts';
import { synchronizeGroupSession } from '../../src/client/openmls-pilot/group-session-sync.ts';
import type { GroupSessionSyncInput } from '../../src/client/openmls-pilot/group-session-sync.ts';
import {
  disposeGroupSessionCheckpoint,
  loadGroupSessionCheckpoint,
  persistGroupSessionCheckpoint,
  openGroupSessionRoster,
  restoreGroupSessionState,
} from '../../src/client/openmls-pilot/group-session-checkpoint.ts';
import { prepareGroupStage } from '../../src/client/openmls-pilot/group-stage.ts';
import type {
  GroupStageObjects,
  PreparedGroupStage,
} from '../../src/client/openmls-pilot/group-stage.ts';
import {
  importTreeKey,
  sealGroupTree,
} from '../../src/client/openmls-pilot/group-tree.ts';
import { memberIdentity } from '../../src/client/openmls-pilot/member-identity.ts';

function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function fixtureDevice(runtime: OpenMlsBindings) {
  const session: AccountSession = {
    accountId: crypto.randomUUID(),
    deviceId: crypto.randomUUID(),
    ecosystem: 'evm',
    address: `0x${'1'.repeat(40)}`,
    name: 'Synthetic group device',
    deviceState: 'pending',
    historyAuthorized: false,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    csrf: 'synthetic',
    profileRevision: 0,
  };
  const identity = await createIdentity(
    session.deviceId,
    'Synthetic group device',
  );
  const recovery = await createRecovery(session.accountId, newSecret());
  const event = await prepareEvent({
    accountId: session.accountId,
    previous: null,
    kind: 'initialize',
    signer: 'recovery',
    signing: recovery.signing,
    root: recovery.root,
    identities: [identity.public],
    ring: freshKeyring(session.accountId),
    profile: null,
  });
  const directory = await eventHash(event);
  const device = await openPilotDevice(runtime, session);
  try {
    const signingKey = encode(device.signing_key());
    const seed = crypto.getRandomValues(new Uint8Array(48));
    const access = await bindPilotArchive({
      runtime,
      authority: {
        session,
        directory,
        sign: (statement) => sign(identity.signing, statement),
      },
      device,
      seed,
    });
    seed.fill(0);
    return {
      session,
      event,
      directory,
      device,
      access,
      sign: (statement: string) => sign(identity.signing, statement),
      member: {
        accountId: session.accountId,
        deviceId: session.deviceId,
        signingKey,
        keyHash: await digest(signingKey),
      },
    };
  } catch (error) {
    device.free();
    throw error;
  }
}

type FixtureDevice = Awaited<ReturnType<typeof fixtureDevice>>;

interface FixtureStage {
  prepared: PreparedGroupStage;
  objects: GroupStageObjects;
}

class GroupFixturePort {
  readonly stages: FixtureStage[] = [];
  replay = false;
  private readonly host: FixtureDevice;
  private readonly guest: FixtureDevice;

  constructor(host: FixtureDevice, guest: FixtureDevice) {
    this.host = host;
    this.guest = guest;
  }

  private stageList(payload: Record<string, unknown>) {
    const after = Number(payload['after']);
    if (
      after > 0 &&
      !this.stages.some(
        ({ prepared }) =>
          prepared.proof.manifest.sequence === after &&
          prepared.id === payload['anchor'],
      )
    )
      return { items: [], next: null, reset: true };
    return {
      items: this.stages
        .filter(
          ({ prepared }) =>
            this.replay ||
            prepared.proof.manifest.sequence > Number(payload['after']),
        )
        .map(({ prepared }) => ({
          id: prepared.id,
          sequence: prepared.proof.manifest.sequence,
        })),
      next: null,
    };
  }

  request(
    operation: string,
    payload: Record<string, unknown>,
  ): Promise<unknown> {
    if (operation === 'group-pilot-stage-list')
      return Promise.resolve(this.stageList(payload));
    const stage = this.stages.find(
      ({ prepared }) => prepared.id === payload['id'],
    );
    if (!stage)
      throw new AccountError(404, 'The synthetic group stage is missing.');
    switch (operation) {
      case 'group-pilot-stage-manifest':
        return Promise.resolve(stage.prepared.proof);
      case 'group-pilot-stage-authority':
        return Promise.resolve(this.host.access);
      case 'group-pilot-stage-roster':
        return Promise.resolve({
          members: [this.host, this.guest]
            .map(({ member, access }) => ({ ...member, access }))
            .sort((a, b) =>
              `${a.accountId}/${a.deviceId}`.localeCompare(
                `${b.accountId}/${b.deviceId}`,
              ),
            ),
          next: null,
        });
      case 'group-pilot-stage-read':
        return Promise.resolve({
          payload: encode(this.part(stage.objects, payload)),
        });
      case 'group-pilot-stage-tree-read': {
        const block = stage.objects.tree?.blocks.get(String(payload['hash']));
        expect(block, 'The synthetic group tree block is missing.');
        return Promise.resolve({ payload: encode(block) });
      }
      default:
        throw new Error('Unexpected synthetic group stage operation.');
    }
  }

  private part(objects: GroupStageObjects, payload: Record<string, unknown>) {
    const name = payload['name'];
    const bytes =
      name === 'commit'
        ? objects.commit
        : name === 'welcome'
          ? objects.welcome
          : objects.tree?.sealed;
    expect(bytes, 'The synthetic group stage part is missing.');
    const offset = Number(payload['index']) * partLimit;
    return bytes.slice(offset, offset + partLimit);
  }
}

async function fixtureGroup(
  host: FixtureDevice,
  guest: FixtureDevice,
): Promise<GroupEvent> {
  const event: GroupEvent = {
    version: 1,
    groupId: crypto.randomUUID(),
    previous: 'c'.repeat(64),
    revision: 2,
    epoch: 2,
    kind: 'add',
    target: guest.session.accountId,
    actor: host.session.accountId,
    deviceId: host.session.deviceId,
    directory: host.directory,
    authorityRevision: 1,
    owner: host.session.accountId,
    members: [
      { accountId: host.session.accountId, role: 'owner', joined: 1 },
      { accountId: guest.session.accountId, role: 'member', joined: 2 },
    ].sort((a, b) =>
      a.accountId.localeCompare(b.accountId),
    ) as GroupEvent['members'],
    consent: null,
    signature: '',
  };
  event.signature = await host.sign(groupEventProof(event));
  return event;
}

function identity(member: FixtureDevice['member']) {
  const { accountId, deviceId, keyHash } = member;
  return { accountId, deviceId, keyHash };
}

async function publishOpening(
  runtime: OpenMlsBindings,
  host: FixtureDevice,
  guest: FixtureDevice,
  group: GroupEvent,
) {
  const [packet] = await prepareOfferedPackages(
    { runtime, locator: guest.session, directory: guest.directory },
    {
      known: new Set(),
      active: new Set(),
      consumed: new Set(),
    },
  );
  expect(
    packet,
    'A simulated offline group recipient did not have a prepared KeyPackage.',
  );
  const packageHash = await digest(encode(packet));
  const additions = openGroupSessionRoster(runtime, [guest.member]);
  try {
    additions.set_key_package(memberIdentity(guest.session), packet);
    host.device.initialize_staged_conversation!(false);
    const pending = host.device.stage_admission!(additions);
    const scope = {
      groupId: group.groupId,
      head: await groupEventHash(group),
      cut: 'a'.repeat(64),
      mlsId: encode(host.device.session_id()),
      sequence: 1,
      previous: null,
      publisher: host.session.accountId,
      device: host.session.deviceId,
    };
    const tree = await sealGroupTree({
      runtime,
      scope,
      tree: host.device.export_staged_ratchet_tree!(),
      key: await importTreeKey(
        host.device.staged_tree_key!(groupTreeContext(scope)),
      ),
    });
    const objects = {
      commit: pending.take_commit(),
      welcome: pending.take_welcome(),
      tree,
    };
    pending.free();
    try {
      const change = await prepareGroupMembershipChange({
        current: [],
        host: identity(host.member),
        additions: [{ ...identity(guest.member), packageHash }],
        removals: [],
      });
      const prepared = await prepareGroupStage({
        scope,
        objects,
        device: host.device,
        change,
      });
      host.device.accept_staged_change!();
      return { stage: { prepared, objects }, packageHash };
    } finally {
      tree.layout.dispose();
    }
  } finally {
    additions.free();
  }
}

async function publishRefresh(
  host: FixtureDevice,
  guest: FixtureDevice,
  opening: FixtureStage,
) {
  const previous = opening.prepared.proof.manifest;
  const objects = {
    commit: host.device.stage_directory_update!(),
    welcome: null,
  };
  const prepared = await prepareGroupStage({
    scope: {
      groupId: previous.groupId,
      head: previous.head,
      cut: 'b'.repeat(64),
      mlsId: previous.mlsId,
      sequence: 2,
      previous: opening.prepared.id,
      publisher: previous.publisher,
      device: previous.device,
    },
    objects,
    device: host.device,
    change: await prepareGroupMembershipChange({
      current: [identity(host.member), identity(guest.member)],
      host: null,
      additions: [],
      removals: [],
    }),
  });
  host.device.accept_staged_change!();
  return { prepared, objects };
}

export async function verifyGroupSynchronization(runtime: OpenMlsBindings) {
  const host = await fixtureDevice(runtime);
  const guest = await fixtureDevice(runtime);
  try {
    const group = await fixtureGroup(host, guest);
    const opening = await publishOpening(runtime, host, guest, group);
    const port = new GroupFixturePort(host, guest);
    port.stages.push(opening.stage);
    const input = {
      runtime,
      group,
      local: guest.session,
      request: (operation: string, payload: Record<string, unknown>) =>
        port.request(operation, payload),
      groupAt: () => Promise.resolve(group),
      history: (accountId: string) =>
        Promise.resolve([
          accountId === host.session.accountId ? host.event : guest.event,
        ]),
    };
    const joined = await synchronizeGroupSession(input);
    expect(
      joined.stage?.id === opening.stage.prepared.id,
      'The group synchronization did not restore the selected offline package.',
    );
    expect(
      !(await knownPilotPackages(guest.session)).includes(opening.packageHash),
      'The group did not retire its consumed package.',
    );
    const refreshed = await publishRefresh(host, guest, opening.stage);
    port.stages.push(refreshed);
    expect(
      (await synchronizeGroupSession(input)).stage?.id ===
        refreshed.prepared.id,
      'The group did not apply the next authenticated stage.',
    );
    port.replay = true;
    expect(
      await synchronizeGroupSession(input).then(
        () => false,
        () => true,
      ),
      'The group accepted a replayed stage sequence.',
    );
    const checkpoint = await loadGroupSessionCheckpoint({
      ...guest.session,
      groupId: group.groupId,
    });
    try {
      expect(
        checkpoint.session?.stage?.id === refreshed.prepared.id,
        'The replay changed the durable stage.',
      );
      const restored = restoreGroupSessionState(
        runtime,
        guest.session,
        checkpoint.session,
      );
      try {
        const message = new TextEncoder().encode(
          'Synthetic synchronized group message',
        );
        const read = restored.receive_from(
          host.device.send(message),
          memberIdentity(host.session),
          host.device.signing_key(),
        );
        expect(
          new TextDecoder().decode(read) === new TextDecoder().decode(message),
          'The synchronized group failed to open a live message.',
        );
      } finally {
        restored.free();
      }
      const scope = { ...guest.session, groupId: group.groupId };
      await persistGroupSessionCheckpoint(scope, {
        ...checkpoint,
        session: null,
      });
      port.replay = false;
      port.stages.splice(0);
      const reset = await synchronizeGroupSession(input);
      expect(
        reset.stage === null && reset.more,
        'The cleared unjoined cursor was not reset.',
      );
      const cleared = await loadGroupSessionCheckpoint(scope);
      try {
        expect(
          cleared.stageCursor === 0 && !cleared.stageCursorId,
          'The cleared group cursor remained persisted.',
        );
      } finally {
        disposeGroupSessionCheckpoint(cleared);
      }
    } finally {
      disposeGroupSessionCheckpoint(checkpoint);
    }
  } finally {
    host.device.free();
    guest.device.free();
  }
  return {
    synchronizedOfflineGroupJoin: true,
    synchronizedGroupEpoch: true,
    stageReplayRejected: true,
    clearedGroupCursorReset: true,
  };
}

interface FixtureReservation {
  prepared: PreparedGroupStage;
  parts: Map<StageObjectName, Map<number, Bytes>>;
  blocks: Map<string, Bytes>;
}

class PublishingFixturePort extends GroupFixturePort {
  group: GroupEvent;
  loseConfirmation = true;
  rejectNext = false;
  private readonly publisher: FixtureDevice;
  private readonly recipient: FixtureDevice;
  private readonly offer: { record: PilotDeviceBinding; hash: string };
  private draft: FixtureReservation | null = null;

  constructor(
    publisher: FixtureDevice,
    recipient: FixtureDevice,
    group: GroupEvent,
    offer: { record: PilotDeviceBinding; hash: string },
  ) {
    super(publisher, recipient);
    this.publisher = publisher;
    this.recipient = recipient;
    this.group = group;
    this.offer = offer;
  }

  override request(
    operation: string,
    payload: Record<string, unknown>,
  ): Promise<unknown> {
    switch (operation) {
      case 'group-pilot-material':
        return this.material(payload);
      case 'group-pilot-stage-reserve':
        return this.reserve(payload);
      case 'group-pilot-stage-put':
        return Promise.resolve(this.put(payload));
      case 'group-pilot-stage-tree-put':
        return Promise.resolve(this.putTree(payload));
      case 'group-pilot-stage-confirm':
        return Promise.resolve(this.confirm(String(payload['id'])));
      default:
        return super.request(operation, payload);
    }
  }

  private async material(payload: Record<string, unknown>) {
    expect(
      payload['excludeAdmitted'] === true,
      'Group preparation offered previously admitted devices.',
    );
    const directories = [this.publisher, this.recipient]
      .map(({ session, directory }) => ({
        accountId: session.accountId,
        head: directory,
      }))
      .sort((a, b) => a.accountId.localeCompare(b.accountId));
    const head = await groupEventHash(this.group);
    return {
      directories,
      cut: await groupAudienceCut(
        { groupId: this.group.groupId, head },
        this.group,
        directories,
      ),
      packages: this.stages.length ? [] : [this.offer],
      next: null,
      session: this.sessionSummary(),
    };
  }

  private sessionSummary() {
    const latest = this.stages.at(-1)?.prepared;
    if (!latest) return null;
    const { sequence, mlsId, version } = latest.proof.manifest;
    return {
      id: latest.id,
      sequence,
      mlsId,
      version,
      hasAuthorizedMembers: true,
    };
  }

  private async reserve(payload: Record<string, unknown>) {
    const proof = groupStageProof(payload['proof']);
    const id = await groupStageId(proof.manifest);
    if (this.stages.some(({ prepared }) => prepared.id === id))
      return { id, ready: true };
    if (this.rejectNext) {
      this.rejectNext = false;
      throw new AccountError(
        409,
        'Synthetic stage cut changed.',
        'stale-send-material',
      );
    }
    if (!this.draft)
      this.draft = {
        prepared: { id, proof },
        parts: new Map(),
        blocks: new Map(),
      };
    expect(
      this.draft.prepared.id === id,
      'The retry generated a different membership stage.',
    );
    return this.progress(this.draft);
  }

  private progress(draft: FixtureReservation) {
    const { id, proof } = draft.prepared;
    const manifest = proof.manifest;
    const references =
      manifest.version === 3 ? (manifest.tree?.blocks ?? []) : [];
    return {
      id,
      ready: false,
      commit: [...(draft.parts.get('commit')?.keys() ?? [])],
      welcome: [...(draft.parts.get('welcome')?.keys() ?? [])],
      tree: [...(draft.parts.get('tree')?.keys() ?? [])],
      missingBlocks: references
        .filter(({ hash }) => !draft.blocks.has(hash))
        .map(({ hash }) => hash),
    };
  }

  private put(payload: Record<string, unknown>) {
    const draft = this.draft;
    expect(
      draft && draft.prepared.id === payload['id'],
      'The synthetic publication reservation is missing.',
    );
    const name = stageObjectName(payload['name']);
    const index = Number(payload['index']);
    const reference = stageObjectRef(draft.prepared.proof.manifest, name);
    expect(
      reference?.parts[index],
      'The synthetic publication part is missing.',
    );
    let parts = draft.parts.get(name);
    if (!parts) draft.parts.set(name, (parts = new Map<number, Bytes>()));
    parts.set(index, base64(payload['payload'], partLimit));
    return { index, hash: reference.parts[index].hash };
  }

  private putTree(payload: Record<string, unknown>) {
    const draft = this.draft;
    expect(
      draft && draft.prepared.id === payload['id'],
      'The synthetic tree reservation is missing.',
    );
    const hash = String(payload['hash']);
    draft.blocks.set(hash, base64(payload['payload'], partLimit));
    return { hash };
  }

  private confirm(id: string) {
    if (this.stages.some(({ prepared }) => prepared.id === id))
      return { id, ready: true };
    const draft = this.draft;
    expect(
      draft && draft.prepared.id === id,
      'The synthetic publication confirmation is missing.',
    );
    const manifest = draft.prepared.proof.manifest;
    const commit = this.object(draft, 'commit');
    const welcome = manifest.welcome ? this.object(draft, 'welcome') : null;
    const tree = manifest.version === 3 ? manifest.tree : null;
    this.stages.push({
      prepared: draft.prepared,
      objects: {
        commit,
        welcome,
        ...(tree
          ? {
              tree: {
                sealed: this.object(draft, 'tree'),
                references: tree.blocks,
                blocks: draft.blocks,
              },
            }
          : {}),
      },
    });
    this.draft = null;
    if (this.loseConfirmation) {
      this.loseConfirmation = false;
      throw new Error('Synthetic interruption after group stage acceptance.');
    }
    return { id, ready: true };
  }

  private object(draft: FixtureReservation, name: StageObjectName): Bytes {
    const ref = stageObjectRef(draft.prepared.proof.manifest, name);
    expect(ref, 'The synthetic stage reference is missing.');
    const output = new Uint8Array(ref.bytes);
    for (const index of ref.parts.keys()) {
      const bytes = draft.parts.get(name)?.get(index);
      expect(bytes, 'An uploaded stage part is missing.');
      output.set(bytes, index * partLimit);
    }
    return output;
  }
}

async function groupRoleUpdate(
  host: FixtureDevice,
  group: GroupEvent,
): Promise<GroupEvent> {
  const changed: GroupEvent = {
    ...group,
    previous: await groupEventHash(group),
    revision: group.revision + 1,
    kind: 'role',
    members: group.members.map((entry) =>
      entry.role === 'member' ? { ...entry, role: 'admin' } : entry,
    ),
    signature: '',
  };
  changed.signature = await host.sign(groupEventProof(changed));
  return changed;
}

async function checkInterruptedPublication(input: {
  publisher: GroupSessionSyncInput;
  recipient: GroupSessionSyncInput;
  port: PublishingFixturePort;
}) {
  const { publisher, recipient, port } = input;
  await advanceGroupAdmission(publisher).then(
    () => {
      throw new Error(
        'The synthetic lost acceptance response was not detected.',
      );
    },
    (error: unknown) => {
      expect(
        error instanceof Error &&
          error.message ===
            'Synthetic interruption after group stage acceptance.',
        'Unexpected group publication error.',
      );
    },
  );
  const interrupted = await loadGroupSessionCheckpoint({
    ...publisher.local,
    groupId: publisher.group.groupId,
  });
  try {
    expect(
      interrupted.pending?.kind === 'stage' &&
        interrupted.pending.prepared.id === port.stages[0]?.prepared.id,
      'The accepted group stage did not survive the lost response.',
    );
  } finally {
    disposeGroupSessionCheckpoint(interrupted);
  }
  const confirmed = await advanceGroupAdmission(publisher);
  expect(
    port.stages.length === 1 &&
      confirmed.stage?.id === port.stages[0]?.prepared.id &&
      !confirmed.pending,
    'The retry duplicated or lost the accepted group stage.',
  );
  expect(
    (await synchronizeGroupSession(recipient)).stage?.id ===
      confirmed.stage?.id,
    'The invited device did not join the published group.',
  );
  return confirmed;
}

async function checkAutomaticRenewal(input: {
  publisher: GroupSessionSyncInput;
  recipient: GroupSessionSyncInput;
  port: PublishingFixturePort;
  next: GroupEvent;
  confirmed: Awaited<ReturnType<typeof advanceGroupAdmission>>;
}) {
  const { publisher, recipient, port, next, confirmed } = input;
  port.group = next;
  port.rejectNext = true;
  const discarded = await advanceGroupAdmission({ ...publisher, group: next });
  expect(
    !discarded.pending &&
      discarded.stage?.id === confirmed.stage?.id &&
      port.stages.length === 1,
    'A definitively rejected commit altered the accepted group state.',
  );
  const renewed = await advanceGroupAdmission({ ...publisher, group: next });
  expect(
    renewed.stage?.manifest.sequence === 2,
    'The publisher did not renew the group after its signed audience cut changed.',
  );
  expect(
    (await synchronizeGroupSession({ ...recipient, group: next })).stage?.id ===
      renewed.stage?.id,
    'The group recipient did not synchronize the renewal.',
  );
}

export async function verifyGroupPublication(runtime: OpenMlsBindings) {
  const host = await fixtureDevice(runtime);
  const guest = await fixtureDevice(runtime);
  try {
    const group = await fixtureGroup(host, guest);
    const [packet] = await prepareOfferedPackages(
      { runtime, locator: guest.session, directory: guest.directory },
      {
        known: new Set(),
        active: new Set(),
        consumed: new Set(),
      },
    );
    expect(packet, 'The group publisher had no eligible remote package.');
    const offer = {
      record: await bindPilotDevice(
        {
          session: guest.session,
          directory: guest.directory,
          sign: guest.sign,
        },
        guest.device,
        packet,
      ),
      hash: await digest(encode(packet)),
    };
    const port = new PublishingFixturePort(host, guest, group, offer);
    const next = await groupRoleUpdate(host, group);
    const events = new Map([
      [await groupEventHash(group), group],
      [await groupEventHash(next), next],
    ]);
    const common = {
      runtime,
      group,
      request: (operation: string, payload: Record<string, unknown>) =>
        port.request(operation, payload),
      groupAt: (head: string) => {
        const event = events.get(head);
        expect(event, 'The synthetic group governance event is missing.');
        return Promise.resolve(event);
      },
      history: (accountId: string) =>
        Promise.resolve([
          accountId === host.session.accountId ? host.event : guest.event,
        ]),
    };
    const publisher = { ...common, local: host.session };
    const recipient = { ...common, local: guest.session };
    const confirmed = await checkInterruptedPublication({
      publisher,
      recipient,
      port,
    });
    await checkAutomaticRenewal({
      publisher,
      recipient,
      port,
      next,
      confirmed,
    });
  } finally {
    host.device.free();
    guest.device.free();
  }
  return {
    automaticGroupAdmission: true,
    acceptedGroupStageRetry: true,
    automaticGroupRenewal: true,
    rejectedGroupStageDiscarded: true,
  };
}
