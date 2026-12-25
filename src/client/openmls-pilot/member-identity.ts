declare const member: unique symbol;

/** The identity of one protected device inside OpenMLS: its account and its
 * device together. A device ID alone is not unique: an installation keeps the
 * same one in every account it signs in to, and a client chooses its own. */
export type MemberIdentity = string & { readonly [member]: true };

const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** 64 hexadecimal characters, the most the protected library accepts: the
 * account's 32, then the device's 32. */
export function memberIdentity(device: {
  accountId: string;
  deviceId: string;
}): MemberIdentity {
  const account = device.accountId.toLowerCase();
  const id = device.deviceId.toLowerCase();
  if (!uuidPattern.test(account) || !uuidPattern.test(id))
    throw new Error('Invalid protected device.');
  return (account.replaceAll('-', '') +
    id.replaceAll('-', '')) as MemberIdentity;
}
