import { t } from '../../shared/i18n/index.ts';
import type { Communities } from './controller.ts';
import type { CommunityScreen } from './screen.ts';
import { mountPublicProfileInvitation } from '../public-action-guidance/index.ts';
import type { PublicActionGate } from '../public-action-guidance/index.ts';
import { mountMentionInput, mentionValue } from '../public-mentions/index.ts';
import type { CommunityState } from '../../shared/communities/index.ts';
import { communityField, followCommunityLink } from './elements.ts';
import { communityPresentationEditor } from './presentation-editor.ts';
import { mountCommunityCreation } from './community-create.ts';
import { mountCommunityBadges } from './badges.ts';
import { mountCommunityStickerEditor } from './community-stickers.ts';
import { mountCommunityContent } from './manage-content.ts';
import { manageGroups } from './manage-tabs.ts';
import { manageDialogOpen } from './manage-dialog.ts';
import { mountCommunityOwnership } from './manage-ownership.ts';
import {
  mountCommunityModeration,
  mountCommunityParticipation,
} from './governance.ts';
import type { CommunityActions } from './actions.ts';
interface EditorOptions {
  controller: Pick<Communities, 'request'>;
  participation: Pick<PublicActionGate, 'allow'>;
  run: (
    work: () => Promise<void>,
    options?: { quiet?: boolean },
  ) => Promise<void>;
  save: (operation: string, data: Record<string, unknown>) => Promise<void>;
  tags: (host: HTMLElement, community: string) => void;
}
/** Owns create/edit mounts, drafts and preview disposal. Selected community and
 * session authority stay in the shell and the existing controller. */
export class CommunityEditor {
  private readonly options: EditorOptions;
  private creationMounted = false;
  private presentation: ReturnType<typeof communityPresentationEditor> | null =
    null;
  constructor(options: EditorOptions) {
    this.options = options;
  }
  reset(): void {
    this.creationMounted = false;
    this.presentation?.dispose();
    this.presentation = null;
  }
  dirty(): boolean {
    return manageDialogOpen() || (this.presentation?.dirty() ?? false);
  }
  retainDraft(next: CommunityState | null): boolean {
    return this.presentation?.retainDraft(next) ?? false;
  }
  accept(next: CommunityState): boolean {
    if (!this.presentation) return false;
    this.presentation.accept(next);
    return true;
  }
  manage(host: HTMLElement, own: CommunityState, signal: AbortSignal): void {
    const id = own.community.id,
      actions = this.actions(signal);
    manageGroups(host, {
      general: (panel) => {
        this.presentation = communityPresentationEditor(panel, own, {
          signal,
          run: this.options.run,
          prepare: (work) => this.options.run(work, { quiet: true }),
          save: (data) => this.options.save('presentation', data),
        });
        mountCommunityBadges(panel, id, actions);
        mountCommunityContent(panel, own, (nsfw) =>
          actions.mutate('nsfw', {
            id,
            revision: own.community.revision,
            nsfw,
          }),
        );
      },
      tags: (panel) => this.options.tags(panel, id),
      stickers: (panel) =>
        mountCommunityStickerEditor(panel, {
          community: id,
          request: actions.request,
          signal,
        }),
      moderation: (panel) => mountCommunityModeration(panel, own, actions),
      ...(own.role === 'owner'
        ? {
            ownership: (panel: HTMLElement) =>
              mountCommunityOwnership(panel, own, actions),
          }
        : {}),
    });
  }
  /** A member's own suspensions, reports and ownership offers. */
  participation(
    host: HTMLElement,
    own: CommunityState,
    signal: AbortSignal,
  ): void {
    mountCommunityParticipation(host, own, this.actions(signal));
  }
  private actions(signal: AbortSignal): CommunityActions {
    return {
      mutate: (operation, data) =>
        this.options.run(() => this.options.save(operation, data)),
      save: this.options.save,
      query: this.options.run,
      request: (operation, data) =>
        this.options.controller.request(operation, data),
      signal,
    };
  }
  private metaForm(
    screen: CommunityScreen,
    card: HTMLElement,
    value: { name: string; description: string; rules: string },
  ) {
    const name = communityField(card, t('Community name'), {
      value: value.name,
      maximum: 100,
    });
    const description = communityField(card, t('Description'), {
      value: value.description,
      maximum: 1000,
      multiline: true,
    });
    const rules = communityField(card, t('Local rules'), {
      value: value.rules,
      maximum: 4000,
      multiline: true,
    });
    mountMentionInput(description, screen.signal);
    return () => ({
      name: name.value,
      description: mentionValue(description),
      rules: rules.value,
    });
  }
  async create(screen: CommunityScreen): Promise<void> {
    if (this.creationMounted) return;

    const allowed = await this.options.participation.allow(
      'create-community',
      screen.signal,
    );
    if (!screen.current() || this.creationMounted) return;
    screen.present();
    this.creationMounted = true;
    if (!allowed) {
      mountPublicProfileInvitation(screen.host, 'create-community');
      return;
    }
    mountCommunityCreation(screen.host, {
      signal: screen.signal,
      run: this.options.run,
      fields: (host) =>
        this.metaForm(screen, host, { name: '', description: '', rules: '' }),
      request: (operation, data) =>
        this.options.controller.request(operation, data),
      current: () => screen.current(),
      // Opened like a link click, so the split workspace keeps the new
      // community in its panel instead of leaving for the full page.
      open: (id) => {
        followCommunityLink(screen.host, `#communities?id=${id}`);
      },
    });
  }
}
