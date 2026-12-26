import { t } from '../../shared/i18n/index.ts';
import { encode } from '../../shared/account/index.ts';
import { communityMeta } from '../../shared/communities/index.ts';
import type { CommunityState } from '../../shared/communities/index.ts';
import type { PendingPublicAvatar } from '../../shared/public-avatar/index.ts';
import { communityElement as el, communityField as field } from './elements.ts';
import { mountImageSlot } from './image-slots.ts';
import { manageButton, manageSection } from './manage-section.ts';

/** Image selection only prepares local bytes; one confirmed request commits the presentation. */
export function communityPresentationEditor(
  host: HTMLElement,
  state: CommunityState,
  access: {
    signal: AbortSignal;
    run: (work: () => Promise<void>) => Promise<void>;
    prepare: (work: () => Promise<void>) => Promise<void>;
    save: (payload: Record<string, unknown>) => Promise<void>;
  },
) {
  let photo = state.pendingPhoto,
    banner = state.pendingBanner ?? null,
    changed = false,
    disposed = false;
  const card = manageSection(host, {
      title: t('Community page'),
      tip: t('community.publication.preview'),
    }),
    section = el('div', '', 'community-presentation-editor'),
    bar = el('div', '', 'set-savebar');
  card.append(section);
  /** The save bar shows only while something differs from what is public. */
  function mark(value: boolean): void {
    changed = value;
    bar.hidden = !value;
  }
  function disableImages(busy: boolean): void {
    section
      .querySelectorAll<HTMLButtonElement>('.community-image-slot button')
      .forEach((button) => {
        button.disabled = busy;
      });
    confirm.disabled = busy;
  }
  function prepare(work: () => Promise<void>): Promise<void> {
    return access.prepare(async () => {
      disableImages(true);
      try {
        await work();
      } finally {
        if (!disposed) disableImages(false);
      }
    });
  }
  const slots = [
    mountImageSlot(section, {
      slot: 'banner',
      current: banner,
      pickLabel: t('Change banner'),
      access: { signal: access.signal, run: prepare },
      change: (value) => {
        banner = value;
        mark(true);
      },
    }),
    mountImageSlot(section, {
      slot: 'photo',
      current: photo,
      pickLabel: t('Change photo'),
      access: { signal: access.signal, run: prepare },
      change: (value) => {
        photo = value;
        mark(true);
      },
    }),
  ];
  const name = field(section, t('Name'), {
      maximum: 100,
      value: state.community.name,
    }),
    description = field(section, t('Description'), {
      maximum: 1000,
      multiline: true,
      value: state.community.description,
    }),
    rules = field(section, t('Rules'), {
      maximum: 4000,
      multiline: true,
      value: state.community.rules,
    });
  section.addEventListener('input', () => {
    mark(true);
  });
  const wire = (value: PendingPublicAvatar | null) =>
    value ? { type: value.type, bytes: encode(value.bytes) } : null;
  const confirm = manageButton(
    t('Save changes'),
    () => {
      void access.run(async () => {
        if (access.signal.aborted || disposed) return;
        const meta = communityMeta({
          name: name.value,
          description: description.value,
          rules: rules.value,
        });
        await access.save({
          id: state.community.id,
          revision: state.community.revision,
          meta,
          photo: wire(photo),
          banner: wire(banner),
        });
        mark(false);
      });
    },
    { tone: 'primary' },
  );
  const notice = el('span', t('Unsaved changes'), 'set-savebar-text');
  notice.setAttribute('role', 'status');
  bar.append(
    el('span', '', 'set-dot'),
    notice,
    manageButton(t('Discard'), () => accept(state), { tone: 'quiet' }),
    confirm,
  );
  section.append(bar);
  mark(false);
  function accept(next: CommunityState): void {
    Object.assign(state, next);
    photo = next.pendingPhoto;
    banner = next.pendingBanner ?? null;
    mark(false);
    name.value = next.community.name;
    description.value = next.community.description;
    rules.value = next.community.rules;
    slots[0]!.update(banner);
    slots[1]!.update(photo);
  }
  const dispose = () => {
    disposed = true;
    slots.forEach((slot) => slot.dispose());
    access.signal.removeEventListener('abort', dispose);
  };
  access.signal.addEventListener('abort', dispose, { once: true });
  return {
    dirty: () => changed,
    retainDraft: (next: CommunityState | null) =>
      changed &&
      next?.community.id === state.community.id &&
      next.role === state.role &&
      !next.community.archived,
    accept,
    dispose,
  };
}
