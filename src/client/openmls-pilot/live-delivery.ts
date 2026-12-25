import { base64, encode, keys, object } from '../../shared/account/index.ts';
import { canonical, digest, eventHash } from '../../shared/devices/index.ts';
import type { DirectoryEvent } from '../../shared/devices/index.ts';
import type { ArchiveDevice } from '../../shared/openmls-pilot/archive-access.ts';
import {
  pilotDeviceBinding,
  verifyPilotDeviceBinding,
} from '../../shared/openmls-pilot/device-binding.ts';
import type { PilotDeviceBinding } from '../../shared/openmls-pilot/device-binding.ts';
import {
  pilotPublicKeyBytes,
  pilotSignatureBytes,
} from '../../shared/openmls-pilot/index.ts';
import type {
  ArchiveEnvelopes,
  ConversationScope,
} from '../../shared/openmls-pilot/index.ts';
import {
  conversationDevices,
  conversationMessageBytes,
  conversationWelcomeBytes,
  livePacketHash,
  liveRosterMember,
} from '../../shared/openmls-pilot/live-delivery.ts';
import type {
  LiveMember,
  LivePacket,
  LiveRoster,
} from '../../shared/openmls-pilot/live-delivery.ts';
import {
  matchesLiveAudience,
  protectedDelivery,
  protectedDeliveryHash,
  protectedDeliveryStatement,
  protectedManifest,
} from '../../shared/openmls-pilot/protected-delivery.ts';
import type {
  ProtectedAudience,
  ProtectedFollowUpManifest,
  ProtectedOpeningManifest,
} from '../../shared/openmls-pilot/protected-delivery.ts';
import type {
  Bytes,
  OpenMlsBindings,
  OpenMlsConversationRoster,
  OpenMlsDevice,
} from './bindings.ts';
import { memberIdentity } from './member-identity.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

function authenticatedText(plaintext: Bytes, scope: ConversationScope): string {
  try {
    const decoded = object(JSON.parse(decoder.decode(plaintext)));
    keys(decoded, ['scope', 'text']);
    if (
      canonical(decoded['scope']) !== canonical(scope) ||
      typeof decoded['text'] !== 'string'
    )
      throw new Error('Experimental authenticated MLS text scope mismatch.');
    return decoded['text'];
  } finally {
    plaintext.fill(0);
  }
}

function scopedText(scope: ConversationScope, text: string): Bytes {
  const plaintext = encoder.encode(canonical({ scope, text }));
  if (plaintext.length <= 8 * 1024) return plaintext;
  plaintext.fill(0);
  throw new Error('Invalid experimental MLS text size.');
}

function senderOf(scope: ConversationScope): ArchiveDevice {
  return { accountId: scope.senderAccount, deviceId: scope.senderDevice };
}

export interface OpeningPin {
  manifest: ProtectedOpeningManifest;
  hash: string;
}

interface LocalGroup {
  runtime: OpenMlsBindings;
  device: OpenMlsDevice;
  local: ArchiveDevice;
  groupId: Bytes;
}

class LiveConversationSession {
  private readonly group: LocalGroup;
  private readonly opening: OpeningPin;

  constructor(group: LocalGroup, opening: OpeningPin) {
    this.group = { ...group, local: { ...group.local } };
    this.opening = structuredClone(opening);
  }

  private assertGroup(): void {
    if (encode(this.group.device.session_id()) !== encode(this.group.groupId))
      throw new Error('Experimental MLS group changed.');
  }

  openingForCheckpoint(): OpeningPin {
    this.assertGroup();
    return structuredClone(this.opening);
  }

  /** The caller supplies the current verified directories in the original opening order. */
  async retireForDirectoryChange({
    sender,
    recipient,
  }: ArchiveEnvelopes<DirectoryEvent>): Promise<void> {
    const { scope, senderDirectory, recipientDirectory } =
      this.opening.manifest;
    if (
      scope.senderAccount !== sender.accountId ||
      scope.recipientAccount !== recipient.accountId
    )
      throw new Error(
        'Experimental MLS retirement accounts differ from the opening.',
      );
    const [senderHead, recipientHead] = await Promise.all([
      eventHash(sender),
      eventHash(recipient),
    ]);
    if (senderHead === senderDirectory && recipientHead === recipientDirectory)
      throw new Error('Experimental MLS opening directories are unchanged.');
    this.group.device.retire_conversation(this.group.groupId);
  }

  async prepare(audience: ProtectedAudience, text: string) {
    const { scope } = audience;
    const { device, local } = this.group;
    const { manifest, hash } = this.opening;
    if (
      local.accountId !== scope.senderAccount ||
      local.deviceId !== scope.senderDevice ||
      !matchesLiveAudience(manifest, audience)
    )
      throw new Error('Experimental MLS session requires a new opening.');
    this.assertGroup();
    const live = {
      welcome: null,
      message: encodeLiveText(device, scope, text),
    };
    return {
      live,
      opening: { id: manifest.scope.id, hash },
      packetHash: await livePacketHash(live),
    };
  }

  async read(input: { scope: ConversationScope; delivery: unknown }) {
    const { scope } = input;
    const { runtime, device } = this.group;
    const { manifest, live, signature } = protectedDelivery(input.delivery);
    if (manifest.version !== 3 || !live || !this.matches(manifest))
      throw new Error('Experimental MLS follow-up differs from its opening.');
    const sender = liveRosterMember(
      this.opening.manifest.roster,
      senderOf(scope),
    );
    const hash = await protectedDeliveryHash(manifest);
    if (
      !sender ||
      canonical(scope) !== canonical(manifest.scope) ||
      manifest.packetHash !== (await livePacketHash(live))
    )
      throw new Error('Experimental MLS follow-up rejected.');
    const signingKey = base64(sender.signingKey, pilotPublicKeyBytes);
    if (!validLiveSignature(runtime, signingKey, hash, signature))
      throw new Error('Experimental MLS follow-up signature rejected.');
    this.assertGroup();
    return { text: receiveLiveText(device, scope, signingKey, live), hash };
  }

  private matches(manifest: ProtectedFollowUpManifest): boolean {
    const opening = this.opening;
    return (
      manifest.opening.id === opening.manifest.scope.id &&
      manifest.opening.hash === opening.hash &&
      matchesLiveAudience(opening.manifest, manifest)
    );
  }
}

export type { LiveConversationSession };

interface PreparedConversation {
  live: LivePacket;
  roster: LiveRoster;
  pinOpening(opening: OpeningPin): LiveConversationSession;
}

interface LiveSend {
  runtime: OpenMlsBindings;
  sender: OpenMlsDevice;
  scope: ConversationScope;
  text: string;
  directories: ArchiveEnvelopes<DirectoryEvent>;
  packages: unknown;
}

async function readyPackage(
  input: LiveSend,
  binding: PilotDeviceBinding,
): Promise<{ member: LiveMember; packageBytes: Bytes } | null> {
  const { sender, scope, runtime, directories } = input;
  const { accountId, deviceId, signingKey, keyPackage } = binding.body;
  if (accountId === scope.senderAccount && deviceId === scope.senderDevice)
    return null;
  const directory =
    accountId === scope.senderAccount
      ? directories.sender
      : directories.recipient;
  await verifyPilotDeviceBinding(
    binding,
    directory,
    runtime.verify_identity_signature,
  );
  const packageBytes = base64(keyPackage, conversationMessageBytes);
  if (
    !sender.accepts_conversation_package(
      packageBytes,
      memberIdentity({ accountId, deviceId }),
      base64(signingKey, pilotPublicKeyBytes),
    )
  )
    return null;
  return {
    member: {
      accountId,
      deviceId,
      signingKey,
      packageHash: await digest(keyPackage),
    },
    packageBytes,
  };
}

export async function prepareLiveConversation(
  input: LiveSend,
): Promise<PreparedConversation | null> {
  if (input.packages === undefined) return null;
  if (
    !Array.isArray(input.packages) ||
    input.packages.length > conversationDevices
  )
    throw new Error('Invalid experimental key package inventory.');
  const prepared = await Promise.all(
    input.packages
      .map(pilotDeviceBinding)
      .map((binding) => readyPackage(input, binding)),
  );
  const ready = prepared.filter((item) => item !== null);
  if (ready.length === 0) return null;
  const { runtime, sender, scope, text } = input;
  const plaintext = scopedText(scope, text);
  const roster = new runtime.ConversationRoster();
  const senderKey = sender.signing_key();
  try {
    roster.add_device(senderIdentity(scope), senderKey);
    for (const { member, packageBytes } of ready) {
      roster.add_device(
        memberIdentity(member),
        base64(member.signingKey, pilotPublicKeyBytes),
      );
      roster.set_key_package(memberIdentity(member), packageBytes);
    }
    const live = {
      welcome: encode(sender.start_conversation(senderIdentity(scope), roster)),
      message: encode(sender.send(plaintext)),
    };
    const local = senderOf(scope);
    const group = {
      runtime,
      device: sender,
      local,
      groupId: sender.session_id(),
    };
    const senderMember = {
      ...local,
      signingKey: encode(senderKey),
      packageHash: null,
    };
    return {
      live,
      roster: {
        members: [senderMember, ...ready.map(({ member }) => member)],
        hash: await livePacketHash(live),
      },
      pinOpening: (opening) => new LiveConversationSession(group, opening),
    };
  } finally {
    plaintext.fill(0);
    roster.free();
  }
}

function validLiveSignature(
  runtime: OpenMlsBindings,
  senderKey: Bytes,
  hash: string,
  signature: string,
): boolean {
  return runtime.verify_identity_signature(
    senderKey,
    protectedDeliveryStatement(hash),
    base64(signature, pilotSignatureBytes),
  );
}

function encodeLiveText(
  device: OpenMlsDevice,
  scope: ConversationScope,
  text: string,
): string {
  const plaintext = scopedText(scope, text);
  try {
    return encode(device.send(plaintext));
  } finally {
    plaintext.fill(0);
  }
}

/** The device that sent this conversation's message, as OpenMLS knows it. */
function senderIdentity(scope: ConversationScope) {
  return memberIdentity({
    accountId: scope.senderAccount,
    deviceId: scope.senderDevice,
  });
}

function receiveLiveText(
  device: OpenMlsDevice,
  scope: ConversationScope,
  senderKey: Bytes,
  live: LivePacket,
): string {
  const plaintext = device.receive_from(
    base64(live.message, conversationMessageBytes),
    senderIdentity(scope),
    senderKey,
  );
  return authenticatedText(plaintext, scope);
}

interface ReadOpening {
  runtime: OpenMlsBindings;
  device: OpenMlsDevice;
  accountDevice: ArchiveDevice;
  senderKey: Bytes;
  scope: ConversationScope;
  delivery: unknown;
}

async function verifyOpening(
  input: Pick<ReadOpening, 'runtime' | 'senderKey' | 'scope' | 'delivery'>,
) {
  const { runtime, senderKey, scope } = input;
  const { manifest, live, signature } = protectedDelivery(input.delivery);
  const hash = await protectedDeliveryHash(manifest);
  if (
    manifest.version !== 2 ||
    !live?.welcome ||
    canonical(scope) !== canonical(manifest.scope) ||
    manifest.roster.hash !== (await livePacketHash(live)) ||
    !validLiveSignature(runtime, senderKey, hash, signature)
  )
    throw new Error('Experimental MLS delivery rejected.');
  const inviter = liveRosterMember(manifest.roster, senderOf(scope));
  if (inviter?.packageHash !== null || inviter.signingKey !== encode(senderKey))
    throw new Error(
      'Experimental MLS inviter differs from its authorized key.',
    );
  return { manifest, live, welcome: live.welcome, hash };
}

export function openingRoster(
  runtime: OpenMlsBindings,
  manifest: ProtectedOpeningManifest,
): OpenMlsConversationRoster {
  const roster = new runtime.ConversationRoster();
  try {
    for (const member of manifest.roster.members)
      roster.add_device(
        memberIdentity(member),
        base64(member.signingKey, pilotPublicKeyBytes),
      );
    return roster;
  } catch (error) {
    roster.free();
    throw error;
  }
}

/** The probe supplies an authenticated pin and a device restored against its MLS roster. */
export async function resumeLiveConversation(input: {
  runtime: OpenMlsBindings;
  device: OpenMlsDevice;
  local: ArchiveDevice;
  opening: OpeningPin;
}): Promise<LiveConversationSession> {
  const { runtime, device, local, opening } = input;
  const manifest = protectedManifest(opening.manifest);
  if (
    manifest.version !== 2 ||
    (await protectedDeliveryHash(manifest)) !== opening.hash
  )
    throw new Error('Experimental checkpoint opening mismatch.');
  const member = liveRosterMember(manifest.roster, local);
  if (member?.signingKey !== encode(device.signing_key()))
    throw new Error('Experimental checkpoint local MLS member mismatch.');
  return new LiveConversationSession(
    { runtime, device, local, groupId: device.session_id() },
    { manifest, hash: opening.hash },
  );
}

export async function readLiveConversation(input: ReadOpening) {
  const { runtime, device, accountDevice, senderKey, scope } = input;
  const { manifest, live, welcome, hash } = await verifyOpening(input);
  const own = liveRosterMember(manifest.roster, accountDevice);
  if (!own?.packageHash || own.signingKey !== encode(device.signing_key()))
    throw new Error('Experimental MLS delivery has no local roster member.');
  const roster = openingRoster(runtime, manifest);
  try {
    device.join_conversation(
      base64(welcome, conversationWelcomeBytes),
      senderIdentity(scope),
      roster,
    );
    const text = receiveLiveText(device, scope, senderKey, live);
    const { accountId, deviceId } = accountDevice;
    const session = new LiveConversationSession(
      {
        runtime,
        device,
        local: { accountId, deviceId },
        groupId: device.session_id(),
      },
      { manifest, hash },
    );
    return { text, hash, session };
  } finally {
    roster.free();
  }
}
