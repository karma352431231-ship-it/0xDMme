import { base64, encode } from '../../shared/account/index.ts';
import { canonical } from '../../shared/devices/index.ts';
import type {
  ConversationScope,
  EncodedArchive,
  EncodedConversationArchive,
  PilotPacket,
} from '../../shared/openmls-pilot/index.ts';
import type { ConversationArchive, DirectArchive } from './archive.ts';
import type { Bytes } from './bindings.ts';
import type { DirectMessage, FirstDelivery } from './direct.ts';

export function encodePilotDelivery(
  delivery: DirectMessage | FirstDelivery,
  archive: DirectArchive,
): PilotPacket {
  if (canonical(delivery.scope) !== canonical(archive.scope))
    throw new Error('Experimental archive delivery mismatch');
  return {
    scope: delivery.scope,
    welcome: 'welcome' in delivery ? encode(delivery.welcome) : null,
    message: encode(delivery.message),
    archive: encodePilotArchive(archive),
  };
}

export function encodePilotArchive(
  archive: ConversationArchive & { signature: Bytes },
): EncodedConversationArchive;
export function encodePilotArchive(archive: DirectArchive): EncodedArchive;
export function encodePilotArchive(archive: DirectArchive): EncodedArchive {
  const common = {
    ciphertext: encode(archive.ciphertext),
    signature: encode(archive.signature),
  };
  if ('version' in archive) {
    return {
      ...common,
      version: archive.version,
      envelopes: {
        sender: encode(archive.envelopes.sender),
        recipient: encode(archive.envelopes.recipient),
      },
    };
  }
  return { ...common, envelope: encode(archive.envelope) };
}

export function decodePilotDelivery(packet: PilotPacket): FirstDelivery {
  if (packet.welcome === null)
    throw new Error('Experimental first delivery requires Welcome');
  return {
    ...decodePilotMessage(packet),
    welcome: base64(packet.welcome, 48 * 1024),
  };
}

export function decodePilotMessage(packet: PilotPacket): DirectMessage {
  return {
    scope: packet.scope,
    message: base64(packet.message, 48 * 1024),
  };
}

export function decodePilotArchive(
  scope: ConversationScope,
  archive: EncodedConversationArchive,
): ConversationArchive & { signature: Bytes };
export function decodePilotArchive(
  scope: ConversationScope,
  archive: EncodedArchive,
): DirectArchive;
export function decodePilotArchive(
  scope: ConversationScope,
  archive: EncodedArchive,
): DirectArchive {
  const common = {
    scope,
    ciphertext: base64(archive.ciphertext, 16 * 1024),
    signature: base64(archive.signature, 2420),
  };
  if ('version' in archive) {
    return {
      ...common,
      version: archive.version,
      envelopes: {
        sender: base64(archive.envelopes.sender, 2048),
        recipient: base64(archive.envelopes.recipient, 2048),
      },
    };
  }
  return { ...common, envelope: base64(archive.envelope, 2048) };
}
