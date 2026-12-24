import type { ConversationMessage } from './conversation-send.ts';
import { object } from '../../shared/account/index.ts';
import type { DirectoryEvent } from '../../shared/devices/index.ts';
import type { VaultAuthority } from '../vault-authority/index.ts';
import type { ConversationPort } from './conversation-authority.ts';
import { PilotConversations } from './conversations.ts';
import { PilotHandleIdentity } from './handle-identity.ts';

const operations: Readonly<Record<string, string>> = {
  'bind-archive': 'handle-protected-bind',
  'device-package-pool': 'handle-protected-pool',
  'archive-material': 'handle-protected-material',
  'publish-protected': 'handle-protected-publish',
  'protected-thread': 'handle-protected-thread',
  'protected-delivery': 'handle-protected-delivery',
  'protected-receipt': 'handle-protected-receipt',
  'acknowledge-protected': 'handle-protected-ack',
};
interface HandleTurn {
  privateAuthority: VaultAuthority;
  handle: VaultAuthority;
  signal: AbortSignal;
}
function scopedPort(
  port: ConversationPort,
  input: HandleTurn,
): ConversationPort {
  const { privateAuthority, handle } = input;
  function request(
    _: VaultAuthority,
    payload: Record<string, unknown>,
    signal: AbortSignal,
  ) {
    const { operation, ...fields } = payload;
    const mapped = operations[String(operation)];
    if (!mapped) throw new Error('Unsupported protected handle operation.');
    return port.request(
      privateAuthority,
      {
        ...fields,
        operation: mapped,
        directory: privateAuthority.directory,
        ...(mapped === 'handle-protected-bind'
          ? {}
          : { handleDirectory: handle.directory }),
      },
      signal,
    );
  }
  return {
    runtime: () => port.runtime(),
    request,
    publish: (authority, wire, signal) =>
      request(authority, object(JSON.parse(wire) as unknown), signal),
  };
}

/** Each verified social turn owns an alias-scoped service while local MLS
 * checkpoints retain the same profile/device IDs between turns. */
export class PilotHandleConversations {
  private readonly identity: PilotHandleIdentity;
  private readonly privateDevices: PilotConversations;
  private readonly port: ConversationPort;
  constructor(port: ConversationPort) {
    this.port = port;
    this.privateDevices = new PilotConversations(port);
    this.identity = new PilotHandleIdentity(port, this.privateDevices);
  }
  preparePrivate(
    authority: VaultAuthority,
    signal: AbortSignal,
  ): Promise<void> {
    return this.privateDevices.activate(authority, signal);
  }
  async open(input: HandleTurn): Promise<PilotHandleTurn> {
    await this.identity.activate(input);
    const service = new PilotConversations(scopedPort(this.port, input));
    await service.activate(input.handle, input.signal);
    return new PilotHandleTurn(service, input);
  }
}
type HandleSend<T = ConversationMessage> = T extends ConversationMessage
  ? Omit<T, 'authority'>
  : never;

export class PilotHandleTurn {
  private readonly service: PilotConversations;
  private readonly input: HandleTurn;
  constructor(service: PilotConversations, input: HandleTurn) {
    this.service = service;
    this.input = input;
  }
  send(input: HandleSend) {
    return this.service.send({
      ...input,
      authority: this.input.handle,
      signal: this.input.signal,
    });
  }
  read(
    peer: string,
    peerHistory: readonly DirectoryEvent[],
    cursor: { before: string | null; message?: string },
  ) {
    return this.service.read({
      authority: this.input.handle,
      privateAuthority: this.input.privateAuthority,
      peer,
      peerHistory,
      signal: this.input.signal,
      advance: true,
      ...cursor,
    });
  }
  openOnce(
    input: Omit<
      Parameters<PilotConversations['openOnce']>[0],
      'local' | 'scope'
    >,
  ) {
    return this.service.openOnce({
      ...input,
      scope: 'public',
      authority: this.input.handle,
      privateAuthority: this.input.privateAuthority,
      local: this.input.handle.session,
    });
  }
  close(): void {
    this.service.clear();
  }
}
