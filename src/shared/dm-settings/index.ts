import { keys, object } from '../account/index.ts';
import { communityBoolean } from '../communities/index.ts';
import { postCount } from '../community-posts/index.ts';
import { profileSummary } from '../profile-social/index.ts';
import type { ProfileSummary } from '../profile-social/index.ts';

/**
 * A profile can refuse new handle conversations (owner, 26/12/2026). It stops
 * only the first contact: conversations that already have a message continue.
 */
export interface DmSettings {
  closed: boolean;
  revision: number;
}
export function dmSettings(value: unknown): DmSettings {
  const data = object(value);
  keys(data, ['closed', 'revision']);
  return {
    closed: communityBoolean(data['closed']),
    revision: postCount(data['revision']),
  };
}
/** Whether the signed-in reader may write to a profile. */
export function dmReach(value: unknown): boolean {
  const data = object(value);
  keys(data, ['allowed']);
  return communityBoolean(data['allowed']);
}
/**
 * The public page with its DM choice. The choice is sent only when asked for
 * (`dms=1`), because installed apps refuse fields they do not know.
 */
export interface ProfilePage extends ProfileSummary {
  acceptsDms: boolean;
}
export function profilePage(value: unknown): ProfilePage {
  const { acceptsDms, ...summary } = object(value);
  return {
    ...profileSummary(summary),
    acceptsDms: communityBoolean(acceptsDms),
  };
}
