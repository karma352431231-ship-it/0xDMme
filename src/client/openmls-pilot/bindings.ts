import type { MemberIdentity } from './member-identity.ts';

export type Bytes = Uint8Array<ArrayBuffer>;

export interface OpenMlsConversationRoster {
  add_device(id: MemberIdentity, signingKey: Bytes): void;
  set_key_package(id: MemberIdentity, bytes: Bytes): void;
  free(): void;
}

export interface OpenMlsGroupChange {
  take_commit(): Bytes;
  take_welcome(): Bytes;
  free(): void;
}

export interface OpenMlsPreparedTreeJoin {
  tree_key(context: Bytes): Bytes;
  free(): void;
}

export interface OpenMlsStagedGroup {
  initialize_staged_conversation(embeddedTree?: boolean): void;
  stage_admission(additions: OpenMlsConversationRoster): OpenMlsGroupChange;
  stage_removal(removals: OpenMlsConversationRoster): Bytes;
  stage_directory_update(): Bytes;
  export_staged_ratchet_tree(): Bytes;
  staged_tree_key(context: Bytes): Bytes;
  current_tree_key(context: Bytes): Bytes;
  prepare_tree_join(welcome: Bytes, groupId: Bytes): OpenMlsPreparedTreeJoin;
  finish_tree_join(
    pending: OpenMlsPreparedTreeJoin,
    inviter: MemberIdentity,
    roster: OpenMlsConversationRoster,
    tree: Bytes,
  ): void;
  accept_staged_change(): void;
  discard_staged_change(): void;
  apply_staged_change(
    packet: Bytes,
    publisher: MemberIdentity,
    key: Bytes,
    additions: OpenMlsConversationRoster,
    removals: OpenMlsConversationRoster,
  ): void;
}

export interface OpenMlsDevice extends Partial<OpenMlsStagedGroup> {
  signing_key(): Bytes;
  key_package(): Bytes;
  start(packageBytes: Bytes, deviceId: MemberIdentity, key: Bytes): Bytes;
  join(welcome: Bytes, deviceId: MemberIdentity, key: Bytes): void;
  send(message: Bytes): Bytes;
  session_id(): Bytes;
  receive(message: Bytes): Bytes;
  accepts_conversation_package(
    packageBytes: Bytes,
    deviceId: MemberIdentity,
    key: Bytes,
  ): boolean;
  start_conversation(
    deviceId: MemberIdentity,
    roster: OpenMlsConversationRoster,
  ): Bytes;
  join_conversation(
    welcome: Bytes,
    inviter: MemberIdentity,
    roster: OpenMlsConversationRoster,
  ): void;
  retire_conversation(expectedGroupId: Bytes): void;
  receive_from(message: Bytes, deviceId: MemberIdentity, key: Bytes): Bytes;
  sign_statement(statement: Bytes): Bytes;
  export_device_for_sealing?(): Bytes;
  export_conversation_for_sealing?(roster: OpenMlsConversationRoster): Bytes;
  free(): void;
}

export interface OpenMlsRecoveryIdentity {
  signing_key(): Bytes;
  export_for_capsule(): Bytes;
  sign(statement: Bytes): Bytes;
  free(): void;
}

export interface OpenMlsBindings {
  wire_suite(): number;
  staged_tree_part_lengths?(tree: Bytes): Uint32Array;
  DirectDevice: {
    new (deviceId: MemberIdentity): OpenMlsDevice;
    restore_device?(
      deviceId: MemberIdentity,
      signingKey: Bytes,
      snapshot: Bytes,
    ): OpenMlsDevice;
    restore_conversation?(
      deviceId: MemberIdentity,
      groupId: Bytes,
      snapshot: Bytes,
      roster: OpenMlsConversationRoster,
    ): OpenMlsDevice;
  };
  ConversationRoster: new () => OpenMlsConversationRoster;
  RecoveryIdentity: {
    new (): OpenMlsRecoveryIdentity;
    restore(bytes: Bytes): OpenMlsRecoveryIdentity;
  };
  archive_public_key(seed: Bytes): Bytes;
  seal_archive_key(key: Bytes, context: Bytes, contentKey: Bytes): Bytes;
  open_archive_key(seed: Bytes, context: Bytes, envelope: Bytes): Bytes;
  verify_identity_signature(
    this: void,
    key: Bytes,
    statement: Bytes,
    signature: Bytes,
  ): boolean;
}

export type ArchiveBindings = Pick<
  OpenMlsBindings,
  'archive_public_key' | 'open_archive_key' | 'RecoveryIdentity'
>;
