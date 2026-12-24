import { canonical } from '../../shared/devices/index.ts';
import { pilotSuite } from '../../shared/openmls-pilot/index.ts';
import type {
  DirectScope,
  PilotSuite,
} from '../../shared/openmls-pilot/index.ts';
import type { Bytes, OpenMlsDevice } from './bindings.ts';

export type { DirectScope } from '../../shared/openmls-pilot/index.ts';
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export interface Participant {
  accountId: string;
  deviceId: string;
  signingKey: Bytes;
}

export interface DirectMessage {
  scope: DirectScope;
  message: Bytes;
}

export interface FirstDelivery extends DirectMessage {
  welcome: Bytes;
}

export function directScope(
  id: string,
  sender: Participant,
  recipient: Participant,
  suite: PilotSuite = pilotSuite,
): DirectScope {
  return {
    suite,
    id,
    senderAccount: sender.accountId,
    senderDevice: sender.deviceId,
    recipientAccount: recipient.accountId,
    recipientDevice: recipient.deviceId,
  };
}

interface DirectText {
  device: OpenMlsDevice;
  scope: DirectScope;
  text: string;
}

function encodeText(scope: DirectScope, text: string): Bytes {
  const message = encoder.encode(canonical({ scope, text }));
  if (!text || message.length > 8 * 1024)
    throw new Error('Invalid experimental direct text');
  return message;
}

export function encryptDirectText({
  device,
  scope,
  text,
}: DirectText): DirectMessage {
  return { scope, message: device.send(encodeText(scope, text)) };
}

export function encryptFirstText(
  input: DirectText & {
    recipient: Participant;
    keyPackage: Bytes;
  },
): FirstDelivery {
  const { device, scope, recipient, keyPackage, text } = input;
  const message = encodeText(scope, text);
  if (
    scope.recipientDevice !== recipient.deviceId ||
    scope.recipientAccount !== recipient.accountId
  ) {
    throw new Error('Experimental recipient scope mismatch');
  }
  const welcome = device.start(
    keyPackage,
    recipient.deviceId,
    recipient.signingKey,
  );
  return { scope, welcome, message: device.send(message) };
}

interface OpenDirectText<Delivery extends DirectMessage> {
  device: OpenMlsDevice;
  delivery: Delivery;
  sender: Participant;
  recipient: Participant;
}

function checkedScope({
  delivery,
  sender,
  recipient,
}: OpenDirectText<DirectMessage>): DirectScope {
  const expected = directScope(
    delivery.scope.id,
    sender,
    recipient,
    delivery.scope.suite,
  );
  if (canonical(delivery.scope) !== canonical(expected)) {
    throw new Error('Experimental delivery scope mismatch');
  }
  return expected;
}

function receiveText(
  device: OpenMlsDevice,
  delivery: DirectMessage,
  expected: DirectScope,
): string {
  const decoded: unknown = JSON.parse(
    decoder.decode(device.receive(delivery.message)),
  );
  if (
    !decoded ||
    typeof decoded !== 'object' ||
    !('scope' in decoded) ||
    canonical(decoded.scope) !== canonical(expected) ||
    !('text' in decoded) ||
    typeof decoded.text !== 'string'
  ) {
    throw new Error('Experimental authenticated text scope mismatch');
  }
  return decoded.text;
}

export function decryptDirectText(
  input: OpenDirectText<DirectMessage>,
): string {
  return receiveText(input.device, input.delivery, checkedScope(input));
}

export function decryptFirstText(input: OpenDirectText<FirstDelivery>): string {
  const { device, delivery, sender } = input;
  const expected = checkedScope(input);
  device.join(delivery.welcome, sender.deviceId, sender.signingKey);
  return receiveText(device, delivery, expected);
}
