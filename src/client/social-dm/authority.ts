import { eventHash, sign } from '../../shared/devices/index.ts';
import {
  socialDeviceName,
  socialDeviceNames,
} from '../../shared/social-dm/index.ts';
import {
  aesKey,
  createRecovery,
  deviceSecrets,
  recoverSecrets,
} from '../device-keys/index.ts';
import {
  freshKeyring,
  prepareEvent,
  remainingIdentities,
} from '../device-operations/index.ts';
import { localIdentity, nameIdentity } from '../device-storage/index.ts';
import type { VaultAuthority } from '../vault-authority/index.ts';
import { pinSocialDirectory } from '../social-directory/index.ts';
import type {
  SocialApi,
  SocialDirectoryPage,
} from '../social-directory/index.ts';
export {
  readSocialDirectory,
  pinSocialHistory,
} from '../social-directory/index.ts';
export type {
  SocialApi,
  SocialDirectoryPage,
} from '../social-directory/index.ts';
async function localSocialIdentity(profile: string, alias: string) {
  const identity = await localIdentity(profile, alias, socialDeviceName);
  if (socialDeviceNames.includes(identity.public.name)) return identity;
  // Failed localized registrations may have saved keys. Correct only local
  // metadata before signing; keep those keys and all signed history intact.
  return nameIdentity(profile, identity, socialDeviceName);
}
/** Reuses the established signed directory and key encapsulation, never private peer data. */
export async function socialAuthority(input: {
  privateAuthority: VaultAuthority;
  directory: SocialDirectoryPage;
  secret: string;
  api: SocialApi;
  alias: string;
}): Promise<VaultAuthority> {
  const { directory, secret, api } = input,
    profile = directory.profile;
  let identity = await localSocialIdentity(profile, input.alias),
    current = directory.events.at(-1) ?? null;
  const events = [...directory.events];
  let ring;
  if (!current) {
    const root = await createRecovery(profile, secret);
    ring = freshKeyring(profile);
    current = await prepareEvent({
      accountId: profile,
      previous: null,
      kind: 'initialize',
      signer: 'recovery',
      signing: root.signing,
      root: root.root,
      identities: [identity.public],
      ring,
      profile: null,
    });
    await api('register', { event: current });
    events.push(current);
  } else if (
    !current.devices.some(
      (d) =>
        d.id === identity.public.id &&
        d.signing === identity.public.signing &&
        d.wrapping === identity.public.wrapping,
    )
  ) {
    if (current.devices.some((d) => d.id === identity.public.id))
      identity = await localSocialIdentity(profile, crypto.randomUUID());
    const recovered = await recoverSecrets(current, secret);
    ring = freshKeyring(profile, recovered.ring);
    const retained = current.devices.filter(
      (d) => directory.active?.includes(d.id) && d.id !== directory.device,
    );
    current = await prepareEvent({
      accountId: profile,
      previous: current,
      kind: 'recover',
      signer: 'recovery',
      signing: recovered.signing,
      root: current.root,
      identities: [...retained, identity.public],
      ring,
      profile: null,
    });
    await api('register', { event: current });
    events.push(current);
  } else ring = await deviceSecrets(identity, current);
  for (const removed of current.devices.filter(
    (d) => d.id !== identity.public.id && !directory.active?.includes(d.id),
  )) {
    ring = freshKeyring(profile, ring);
    current = await prepareEvent({
      accountId: profile,
      previous: current,
      kind: 'revoke',
      signer: identity.public.id,
      signing: identity.signing,
      root: current.root,
      identities: remainingIdentities(current, removed.id),
      ring,
      profile: null,
    });
    await api('register', { event: current });
    events.push(current);
  }
  await pinSocialDirectory({ ...directory, events });
  const ready = current;
  return {
    session: {
      accountId: profile,
      deviceId: identity.public.id,
      csrf: input.privateAuthority.session.csrf,
    },
    offline: false,
    directory: await eventHash(ready),
    epoch: ring.epoch,
    events,
    key: async (epoch) => {
      const value = ring.keys[epoch - 1];
      if (!value) throw new Error('DM key epoch unavailable.');
      return aesKey(value);
    },
    sign: (proof) => sign(identity.signing, proof),
  };
}
