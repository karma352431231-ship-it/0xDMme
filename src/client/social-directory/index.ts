import { object, uuid } from '../../shared/account/index.ts';
import {
  canonical,
  digest,
  verifyHistory,
} from '../../shared/devices/index.ts';
import type { DirectoryEvent } from '../../shared/devices/index.ts';
import { socialDirectory } from '../../shared/social-dm/index.ts';
import { readCheckpoint, saveCheckpoint } from '../device-storage/index.ts';
export type SocialApi = (
  operation: string,
  payload: Record<string, unknown>,
) => Promise<unknown>;
export interface SocialDirectoryPage {
  profile: string;
  events: DirectoryEvent[];
  device: string | null;
  active: string[] | null;
}

export async function readSocialDirectory(
  api: SocialApi,
  peer: string | null,
): Promise<SocialDirectoryPage> {
  const events: DirectoryEvent[] = [];
  let result: SocialDirectoryPage | null = null;
  for (let page = 0; page < 16; page++) {
    const raw = directoryPage(
      await api('directory', { peer, after: events.length }),
    );
    const profile = raw.profile;
    if (peer !== null && profile !== peer)
      throw new Error('Directory belongs to another public profile.');
    events.push(...raw.events);
    result = {
      profile,
      events,
      device: raw.device,
      active: raw.active,
    };
    if (raw.next === null) break;
    if (page === 15) throw new Error('DM directory exceeds the limit.');
  }
  if (!result) throw new Error('DM directory missing.');
  await pinSocialDirectory(result);
  return result;
}
function directoryPage(input: unknown) {
  const raw = object(input);
  if (
    !Array.isArray(raw['events']) ||
    raw['events'].length > 8 ||
    (raw['next'] !== null && !raw['events'].length)
  )
    throw new Error('Invalid DM directory page.');
  return {
    profile: uuid(raw['profile']),
    events: raw['events'].map(socialDirectory),
    device: raw['device'] === null ? null : uuid(raw['device']),
    active: raw['active'] === null ? null : activeAliases(raw['active']),
    next: raw['next'],
  };
}
function activeAliases(input: unknown): string[] {
  if (!Array.isArray(input) || input.length > 32)
    throw new Error('Invalid DM devices.');
  return input.map(uuid);
}
export async function pinSocialDirectory(
  result: SocialDirectoryPage,
): Promise<void> {
  await pinHistory(result.profile, result.events, 'current');
}
/** Historical prefixes may be older than the current checkpoint, but never change its root or chain. */
export async function pinSocialHistory(
  profile: string,
  events: DirectoryEvent[],
): Promise<void> {
  return pinHistory(profile, events, 'historical');
}
async function pinHistory(
  profile: string,
  events: DirectoryEvent[],
  snapshot: 'current' | 'historical',
): Promise<void> {
  const current = await verifyHistory(events, profile),
    old = await readCheckpoint(profile);
  if (snapshot === 'current' && old.events.length > events.length)
    throw new Error('DM directory rolled back.');
  if (!current) {
    if (old.events.length) throw new Error('DM directory disappeared.');
    return;
  }
  const trustedRoot = await digest(canonical(current.root)),
    through = Math.min(events.length, old.events.length);
  if (
    old.trustedRoot &&
    (old.trustedRoot !== trustedRoot ||
      canonical(events.slice(0, through)) !==
        canonical(old.events.slice(0, through)))
  )
    throw new Error('Historical DM identity differs from the trusted copy.');
  if (events.length > old.events.length)
    await saveCheckpoint(profile, { events, trustedRoot });
}
