import { t } from '../../shared/i18n/index.ts';
import { dmReach } from '../../shared/dm-settings/index.ts';
import type { ProfilePage } from '../../shared/dm-settings/index.ts';
import { communityIcon } from '../communities/index.ts';
import type { PublicProfiles } from './controller.ts';

/**
 * "Message" on a profile page and its preview card, before the other actions
 * and independent of following. A profile that refuses new conversations
 * shows it only to someone who already has one with it.
 */
export async function messageLink(
  host: HTMLElement,
  page: Pick<ProfilePage, 'profile' | 'acceptsDms'>,
  access: { controller: PublicProfiles | undefined; signal: AbortSignal },
): Promise<void> {
  const target = page.profile.id;
  if (!page.acceptsDms && !(await reaches(access.controller, target))) return;
  if (access.signal.aborted) return;
  const link = document.createElement('a');
  link.className = 'profile-message';
  link.href = `#communities?view=dms&dm=${target}`;
  link.append(communityIcon('comment'), t('Message'));
  host.prepend(link);
}
async function reaches(
  controller: PublicProfiles | undefined,
  target: string,
): Promise<boolean> {
  if (!controller?.hasSession() || !controller.profile) return false;
  return dmReach(await controller.perform('dm-reach', { target }));
}
