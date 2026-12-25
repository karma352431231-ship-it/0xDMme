import { AccountError, base64 } from '../../shared/account/index.ts';
import { groupTreeContext } from '../../shared/openmls-pilot/group-tree.ts';
import type {
  GroupTreeBlockRef,
  GroupTreeScope,
} from '../../shared/openmls-pilot/group-tree.ts';
import { bytesHash } from '../../shared/vault/index.ts';
import type {
  Bytes,
  OpenMlsConversationRoster,
  OpenMlsDevice,
} from './bindings.ts';
import {
  importTreeKey,
  openTreeLayout,
  reconstructGroupTree,
} from './group-tree.ts';
import type { GroupTreeLayout } from './group-tree.ts';
import { memberIdentity } from './member-identity.ts';

export interface ProtectedTreeDelivery {
  sealed: Bytes;
  references: readonly GroupTreeBlockRef[];
  read: (ref: GroupTreeBlockRef) => Promise<Bytes>;
}

async function verifiedTreeBlocks(delivery: ProtectedTreeDelivery) {
  const blocks = new Map<string, Bytes>();
  for (const ref of delivery.references) {
    const bytes = await delivery.read(ref);
    if (ref.bytes !== bytes.length || (await bytesHash(bytes)) !== ref.hash)
      throw new AccountError(
        400,
        'Experimental tree block differs from the signed stage.',
      );
    blocks.set(ref.hash, bytes);
  }
  return blocks;
}

/** The caller supplies a disposable restored device and a verified stage.
 * Complete network reads before OpenMLS consumes the one-time KeyPackage.
 * On local authentication failure, discard that device and keep its original sealed state. */
export async function joinProtectedTree(input: {
  device: OpenMlsDevice;
  scope: GroupTreeScope;
  welcome: Bytes;
  roster: OpenMlsConversationRoster;
  delivery: ProtectedTreeDelivery;
}): Promise<GroupTreeLayout> {
  const { device, scope, welcome, roster, delivery } = input;
  if (!device.prepare_tree_join || !device.finish_tree_join)
    throw new Error('This OpenMLS runtime cannot open a protected group tree.');
  const blocks = await verifiedTreeBlocks(delivery);
  const pending = device.prepare_tree_join(welcome, base64(scope.mlsId, 16));
  let layout: GroupTreeLayout | undefined;
  let pendingOwned = true;
  try {
    const key = await importTreeKey(pending.tree_key(groupTreeContext(scope)));
    layout = await openTreeLayout({ scope, ...delivery, key });
    const tree = await reconstructGroupTree({
      scope,
      layout,
      read: (ref) => {
        const block = blocks.get(ref.hash);
        if (!block)
          throw new AccountError(409, 'Experimental tree block unavailable.');
        return Promise.resolve(block);
      },
    });
    pendingOwned = false;
    device.finish_tree_join(
      pending,
      memberIdentity({ accountId: scope.publisher, deviceId: scope.device }),
      roster,
      tree,
    );
    return layout;
  } catch (error) {
    layout?.dispose();
    throw error;
  } finally {
    if (pendingOwned) pending.free();
  }
}
