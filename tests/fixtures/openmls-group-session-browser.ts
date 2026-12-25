import { encode } from '../../src/shared/account/index.ts';
import { digest } from '../../src/shared/devices/index.ts';
import { groupTreeContext } from '../../src/shared/openmls-pilot/group-tree.ts';
import type {
  OpenMlsBindings,
  OpenMlsDevice,
} from '../../src/client/openmls-pilot/bindings.ts';
import {
  commitChunkedDeviceCheckpoint,
  readChunkedDeviceCheckpoint,
} from '../../src/client/openmls-pilot/device-secret-store.ts';
import {
  openGroupHistoryCopy,
  openLiveGroupHistoryCopy,
  prepareGroupHistoryCopy,
} from '../../src/client/openmls-pilot/group-archive-message.ts';
import { prepareGroupMembershipChange } from '../../src/client/openmls-pilot/group-membership.ts';
import {
  captureGroupSessionState,
  disposeGroupSessionCheckpoint,
  loadGroupSessionCheckpoint,
  openGroupSessionRoster,
  persistGroupSessionCheckpoint,
  restoreGroupSessionState,
} from '../../src/client/openmls-pilot/group-session-checkpoint.ts';
import type {
  GroupSessionCheckpoint,
  GroupSessionMember,
} from '../../src/client/openmls-pilot/group-session-checkpoint.ts';
import { prepareGroupStage } from '../../src/client/openmls-pilot/group-stage.ts';
import {
  importTreeKey,
  restoreGroupTreeLayout,
  sealGroupTree,
  snapshotGroupTreeLayout,
} from '../../src/client/openmls-pilot/group-tree.ts';
import { joinProtectedTree } from '../../src/client/openmls-pilot/group-tree-join.ts';
import { bytesHash } from '../../src/shared/vault/index.ts';
import { memberIdentity } from '../../src/client/openmls-pilot/member-identity.ts';

function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function locator() {
  return { accountId: crypto.randomUUID(), deviceId: crypto.randomUUID() };
}

async function member(
  device: OpenMlsDevice,
  local: ReturnType<typeof locator>,
): Promise<GroupSessionMember> {
  const signingKey = encode(device.signing_key());
  return { ...local, signingKey, keyHash: await digest(signingKey) };
}

async function checkChunkedCheckpoint() {
  const scope = {
    slot: `synthetic-chunked-${crypto.randomUUID()}`,
    maximum: 6 * 1024 * 1024,
  };
  const large = new Uint8Array(4 * 1024 * 1024 + 3);
  large[0] = 11;
  large[large.length - 1] = 91;
  const small = Uint8Array.of(31, 3);
  const initial = {
    ...scope,
    expected: 0,
    parts: [large, new Uint8Array(), small],
  };
  expect(
    await commitChunkedDeviceCheckpoint(initial),
    'Chunked state could not be saved.',
  );
  expect(
    !(await commitChunkedDeviceCheckpoint(initial)),
    'A stale chunked checkpoint was accepted.',
  );
  const saved = await readChunkedDeviceCheckpoint(scope);
  expect(
    saved?.revision === 1 && saved.parts.length === 3,
    'Chunked state could not be reopened.',
  );
  expect(
    (await bytesHash(saved.parts[0]!)) === (await bytesHash(large)),
    'A chunk boundary altered the sealed state.',
  );
  expect(
    saved.parts[1]!.length === 0 &&
      (await bytesHash(saved.parts[2]!)) === (await bytesHash(small)),
    'Logical chunked part boundaries were lost.',
  );
  expect(
    await commitChunkedDeviceCheckpoint({
      ...scope,
      expected: 1,
      parts: [small],
    }),
    'Chunked state replacement failed.',
  );
  const replaced = await readChunkedDeviceCheckpoint(scope);
  expect(
    replaced?.revision === 2 &&
      replaced.parts.length === 1 &&
      (await bytesHash(replaced.parts[0]!)) === (await bytesHash(small)),
    'Replacing the chunked checkpoint retained an obsolete revision.',
  );
}

export async function verifyGroupSessionPersistence(runtime: OpenMlsBindings) {
  await checkChunkedCheckpoint();
  const local = locator();
  const guestLocal = locator();
  const groupId = crypto.randomUUID();
  const scope = { ...local, groupId };
  const host = new runtime.DirectDevice(memberIdentity(local));
  const guest = new runtime.DirectDevice(memberIdentity(guestLocal));
  try {
    const current = [await member(host, local)];
    const invited = await member(guest, guestLocal);
    const packet = guest.key_package();
    const additions = openGroupSessionRoster(runtime, [invited]);
    try {
      additions.set_key_package(memberIdentity(guestLocal), packet);
      host.initialize_staged_conversation!(false);
      const change = await prepareGroupMembershipChange({
        current: [],
        host: { ...local, keyHash: current[0]!.keyHash },
        additions: [
          {
            ...guestLocal,
            keyHash: invited.keyHash,
            packageHash: await digest(encode(packet)),
          },
        ],
        removals: [],
      });
      const staged = host.stage_admission!(additions);
      const stageScope = {
        groupId,
        head: 'a'.repeat(64),
        cut: 'b'.repeat(64),
        mlsId: encode(host.session_id()),
        sequence: 1,
        previous: null,
        publisher: local.accountId,
        device: local.deviceId,
      };
      const tree = await sealGroupTree({
        runtime,
        scope: stageScope,
        tree: host.export_staged_ratchet_tree!(),
        key: await importTreeKey(
          host.staged_tree_key!(groupTreeContext(stageScope)),
        ),
      });
      const objects = {
        commit: staged.take_commit(),
        welcome: staged.take_welcome(),
        tree,
      };
      staged.free();
      try {
        const prepared = await prepareGroupStage({
          scope: stageScope,
          objects,
          device: host,
          change,
        });
        const state: GroupSessionCheckpoint = {
          revision: 0,
          stageCursor: 0,
          receivedThrough: 0,
          session: {
            mlsId: stageScope.mlsId,
            roster: current,
            snapshot: captureGroupSessionState(runtime, host, current),
            stage: null,
            treeLayout: null,
          },
          pending: {
            kind: 'stage',
            prepared,
            objects,
            nextRoster: [...current, invited],
            nextTreeLayout: snapshotGroupTreeLayout(stageScope, tree.layout),
          },
        };
        await persistGroupSessionCheckpoint(scope, state);
        disposeGroupSessionCheckpoint(state);
        await reopenStageAndMessage(runtime, scope, guest, prepared.id);
      } finally {
        tree.layout.dispose();
      }
    } finally {
      additions.free();
    }
  } finally {
    host.free();
    guest.free();
  }
  return {
    chunkedCheckpoint: true,
    durableGroupStage: true,
    durableGroupMessage: true,
  };
}

async function reopenStageAndMessage(
  runtime: OpenMlsBindings,
  scope: ReturnType<typeof locator> & { groupId: string },
  guest: OpenMlsDevice,
  id: string,
) {
  const state = await loadGroupSessionCheckpoint(scope);
  try {
    const { session, pending } = state;
    expect(
      session && pending?.kind === 'stage' && pending.prepared.id === id,
      'The exact pending group stage was lost.',
    );
    const manifest = pending.prepared.proof.manifest;
    expect(
      manifest.version === 3 &&
        manifest.tree &&
        pending.objects.tree &&
        pending.objects.welcome &&
        pending.nextTreeLayout,
      'The pending protected group tree was lost.',
    );
    expect(
      (await bytesHash(pending.objects.commit)) === manifest.commit.hash,
      'The pending membership commit changed.',
    );
    const tree = pending.objects.tree;
    const roster = openGroupSessionRoster(runtime, pending.nextRoster);
    try {
      const layout = await joinProtectedTree({
        device: guest,
        scope: manifest,
        welcome: pending.objects.welcome,
        roster,
        delivery: {
          ...tree,
          read: (reference) => {
            const bytes = tree.blocks.get(reference.hash);
            expect(bytes, 'A pending tree block disappeared.');
            return Promise.resolve(bytes);
          },
        },
      });
      layout.dispose();
    } finally {
      roster.free();
    }
    const restoredLayout = restoreGroupTreeLayout(
      manifest,
      pending.nextTreeLayout,
    );
    restoredLayout.dispose();
    const device = restoreGroupSessionState(runtime, scope, session);
    try {
      device.accept_staged_change!();
      await persistPendingGroupMessage({
        runtime,
        scope,
        state,
        device,
        guest,
      });
    } finally {
      device.free();
    }
  } finally {
    disposeGroupSessionCheckpoint(state);
  }
}

async function persistPendingGroupMessage(input: {
  runtime: OpenMlsBindings;
  scope: ReturnType<typeof locator> & { groupId: string };
  state: GroupSessionCheckpoint;
  device: OpenMlsDevice;
  guest: OpenMlsDevice;
}) {
  const { runtime, scope, state, device, guest } = input;
  const stage = state.pending;
  expect(
    stage?.kind === 'stage' && stage.prepared.proof.manifest.version === 3,
    'The group stage was unavailable.',
  );
  const { manifest } = stage.prepared.proof;
  const epoch = {
    scope: {
      groupId: scope.groupId,
      head: manifest.head,
      cut: manifest.cut,
      epoch: 1,
      id: crypto.randomUUID(),
      publisher: scope.accountId,
      device: scope.deviceId,
    },
    key: await crypto.subtle.generateKey(
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    ),
  };
  const text = 'Synthetic durable group message';
  const copy = await prepareGroupHistoryCopy({
    epoch,
    scope: {
      groupId: scope.groupId,
      archiveId: epoch.scope.id,
      id: crypto.randomUUID(),
      sender: scope.accountId,
      device: scope.deviceId,
    },
    sender: device,
    live: { stage: stage.prepared.id, mlsId: manifest.mlsId },
    text,
  });
  const saved: GroupSessionCheckpoint = {
    revision: state.revision,
    stageCursor: 1,
    receivedThrough: 0,
    session: {
      mlsId: manifest.mlsId,
      roster: stage.nextRoster,
      snapshot: captureGroupSessionState(runtime, device, stage.nextRoster),
      stage: { id: stage.prepared.id, manifest },
      treeLayout: stage.nextTreeLayout?.slice() ?? null,
    },
    pending: { kind: 'message', head: manifest.head, ...copy },
  };
  await persistGroupSessionCheckpoint(scope, saved);
  disposeGroupSessionCheckpoint(saved);
  const reloaded = await loadGroupSessionCheckpoint(scope);
  try {
    expect(
      reloaded.session && reloaded.pending?.kind === 'message',
      'The pending group message was lost.',
    );
    expect(
      (await openGroupHistoryCopy({
        runtime,
        epoch,
        ...reloaded.pending,
        senderKey: device.signing_key(),
      })) === text,
      'The saved group message ciphertext changed.',
    );
    expect(
      (await openLiveGroupHistoryCopy({
        runtime,
        epoch: epoch.scope,
        ...reloaded.pending,
        device: guest,
        senderKey: device.signing_key(),
      })) === text,
      'The exact saved MLS packet did not open in the admitted group member.',
    );
    const sender = restoreGroupSessionState(runtime, scope, reloaded.session);
    try {
      const next = Uint8Array.of(7, 2, 9);
      expect(
        (await bytesHash(
          guest.receive_from(
            sender.send(next),
            memberIdentity(scope),
            sender.signing_key(),
          ),
        )) === (await bytesHash(next)),
        'The restored group send ratchet failed.',
      );
    } finally {
      sender.free();
    }
  } finally {
    disposeGroupSessionCheckpoint(reloaded);
  }
}
