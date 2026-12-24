import {
  measurePrivateSend,
  privateSendPoint,
} from '../chat-sync-diagnostics/index.ts';
import { object } from '../../shared/account/index.ts';
import { ensureMessageRecovery } from '../message-recovery/index.ts';
import { openMessageMachine } from '../message-session/index.ts';
import type { MessageCrypto } from '../message-crypto/index.ts';
import type { PeerIdentity } from '../peer-identity/index.ts';
import { readGroupPage } from './reader.ts';
import type { GroupContext } from './authority.ts';
import type { GroupState } from './governance.ts';
import type { PilotGroups } from '../openmls-pilot/index.ts';
interface ReadLeaseContext extends GroupContext {
  group: GroupState;
  identities: PeerIdentity;
  protectedGroups?: PilotGroups;
}
function hasLegacyPacket(raw: unknown): boolean {
  const items = object(raw)['items'];
  if (!Array.isArray(items)) throw new Error('Invalid group history page.');
  return items.some((value: unknown) => {
    const packet = object(value)['packet'];
    return (
      packet !== null && packet !== undefined && object(packet)['version'] !== 2
    );
  });
}

/** Index-only turns never initialize an SDK. Packet reads in one exclusive
 * authority turn share one machine; a borrowed foreground machine stays owned
 * by its caller. No lease survives a continuation boundary. */
export class GroupMessageLease {
  private readonly context: ReadLeaseContext;
  private readonly borrowed: boolean;
  private machine: MessageCrypto | null;
  constructor(context: ReadLeaseContext, machine?: MessageCrypto) {
    this.context = context;
    this.machine = machine ?? null;
    this.borrowed = machine !== undefined;
  }
  async read(raw: unknown) {
    const c = this.context;
    const machine =
      this.machine ??
      (!c.protectedGroups || hasLegacyPacket(raw)
        ? await this.open()
        : undefined);
    const result = await measurePrivateSend(
      c.diagnostic,
      'receipt-verify',
      () => readGroupPage({ ...c, ...(machine ? { machine } : {}) }, raw),
    );
    privateSendPoint(c.diagnostic, 'receipt-verify', {
      receiptItems: result.views.length,
    });
    if (result.receipts.length)
      await c.api('group-message-received', {
        groupId: c.group.state.groupId,
        head: c.group.head,
        items: result.receipts,
      });
    return result;
  }
  private async open(): Promise<MessageCrypto> {
    if (this.machine) return this.machine;
    const c = this.context;
    await measurePrivateSend(c.diagnostic, 'recovery', () =>
      ensureMessageRecovery(c.authority, c.api),
    );
    this.machine = await measurePrivateSend(
      c.diagnostic,
      'receipt-sdk-open',
      () => openMessageMachine(c.authority, c.api),
    );
    await measurePrivateSend(c.diagnostic, 'receipt-sdk-prepare', () =>
      this.machine!.prepare(c.authority),
    );
    return this.machine;
  }
  close(): void {
    if (!this.borrowed) this.machine?.close();
    this.machine = null;
  }
}
