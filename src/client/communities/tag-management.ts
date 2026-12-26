import { keys, object } from '../../shared/account/index.ts';
import { communityCursor } from '../../shared/communities/index.ts';
import {
  defaultPostTag,
  defaultPostTags,
  tagPage,
} from '../../shared/community-posts/index.ts';
import type { PostTag } from '../../shared/community-posts/index.ts';
import { t, translatedError } from '../../shared/i18n/index.ts';
import type { Communities } from './controller.ts';
import { communityElement as el } from './elements.ts';
import { openManageDialog } from './manage-dialog.ts';
import {
  manageButton,
  manageIconButton,
  manageNote,
  manageRow,
  manageSection,
  manageTile,
} from './manage-section.ts';
import { postTagName } from './presentation.ts';

interface TagEditor {
  community: string;
  lifetime: AbortController;
  app: HTMLElement;
  own: HTMLElement;
  status: HTMLElement;
  input: HTMLInputElement;
  add: HTMLButtonElement;
}
/** Tags read in one go; far above what a community uses. */
const pageLimit = 20;

/**
 * Owns the isolated tag editor, its retry identity and pending work. The
 * app's tags are the same everywhere and stay; a community adds and removes
 * only its own (owner, 26/12/2026).
 */
export class TagManagement {
  private readonly controller: Pick<Communities, 'request'>;
  private editor: TagEditor | null = null;
  private busy = false;
  /** Survives a failed answer, so a retry cannot create the tag twice. */
  private created: string = crypto.randomUUID();

  constructor(controller: Pick<Communities, 'request'>) {
    this.controller = controller;
  }

  canActivate(): boolean {
    return !this.busy;
  }

  dispose(): void {
    this.editor?.lifetime.abort();
    this.editor = null;
  }

  mount(container: HTMLElement, community: string): void {
    this.dispose();
    const own = manageSection(container, {
        title: t('Your community’s tags'),
        tip: t(
          'Only this community has these tags. Removing one keeps it on posts that already use it.',
        ),
      }),
      form = el('div', '', 'manage-add'),
      input = el('input'),
      list = el('div', '', 'manage-list'),
      status = el('p', '', 'set-status'),
      app = manageSection(container, {
        title: t('App tags'),
        tip: t('Every community has these tags. They cannot be removed.'),
      });
    const add = manageButton(t('Add tag'), () => void this.create(), {
      tone: 'primary',
    });
    input.type = 'text';
    input.maxLength = 36;
    input.placeholder = t('New tag name');
    input.setAttribute('aria-label', t('New tag name'));
    input.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' || event.isComposing) return;
      event.preventDefault();
      void this.create();
    });
    status.setAttribute('role', 'status');
    app.classList.add('manage-chips');
    form.append(input, add);
    own.append(form, list);
    own.after(status);
    this.created = crypto.randomUUID();
    this.editor = {
      community,
      lifetime: new AbortController(),
      app,
      own: list,
      status,
      input,
      add,
    };
    void this.load(this.editor);
  }

  private async load(editor: TagEditor): Promise<void> {
    try {
      const tags = await this.read(editor);
      if (editor.lifetime.signal.aborted) return;
      const own = tags.filter((tag) => !defaultPostTag(tag.label));
      editor.own.replaceChildren(
        ...(own.length
          ? own.map((tag) => this.row(tag))
          : [manageNote(t('No tags of your own yet.'))]),
      );
      this.appTags(editor, tags);
    } catch {
      if (editor.lifetime.signal.aborted) return;
      editor.own.replaceChildren(
        manageNote(t('Tags currently unavailable.')),
        manageButton(t('Try again'), () => void this.load(editor)),
      );
    }
  }

  private async read(editor: TagEditor): Promise<PostTag[]> {
    const tags: PostTag[] = [];
    let after: string | null = null;
    for (let page = 0; page < pageLimit; page++) {
      const found = tagPage(
        await this.controller.request('tag-list', {
          id: editor.community,
          after,
        }),
      );
      tags.push(...found.items);
      after = communityCursor(found.next);
      if (!after || editor.lifetime.signal.aborted) break;
    }
    return tags;
  }

  /** An app tag someone turned off before they were fixed can be put back. */
  private appTags(editor: TagEditor, tags: PostTag[]): void {
    const present = new Set(tags.map((tag) => defaultPostTag(tag.label)));
    editor.app.replaceChildren(
      ...defaultPostTags.map((label) => {
        const name = postTagName(label);
        if (present.has(label)) return el('span', name, 'manage-tag');
        const restore = manageButton(
          t('Turn on {0}', [name]),
          () => void this.add(label, crypto.randomUUID()),
          { icon: 'plus' },
        );
        return restore;
      }),
    );
  }

  private row(tag: PostTag): HTMLElement {
    return manageRow({
      lead: manageTile('tag'),
      label: tag.label,
      controls: [
        manageIconButton('trash', t('Remove the tag {0}', [tag.label]), () =>
          this.confirmRemoval(tag),
        ),
      ],
    });
  }

  private confirmRemoval(tag: PostTag): void {
    const editor = this.editor;
    if (!editor) return;
    openManageDialog({
      title: t('Remove the tag {0}?', [tag.label]),
      text: t(
        'New posts can no longer use it. Posts that already have it keep it.',
      ),
      signal: editor.lifetime.signal,
      run: (work) => work(),
      actions: [
        {
          label: t('Remove tag'),
          tone: 'danger',
          work: async () => {
            await this.send(editor, 'tag-remove', { tag: tag.id });
            await this.load(editor);
          },
        },
      ],
    });
  }

  private async create(): Promise<void> {
    const { input } = this.editor ?? {};
    if (!input?.value.trim()) return;
    if (await this.add(input.value, this.created)) {
      this.created = crypto.randomUUID();
      input.value = '';
    }
  }

  private async add(label: string, tag: string): Promise<boolean> {
    const editor = this.editor;
    if (!editor || this.busy) return false;
    this.busy = editor.add.disabled = true;
    editor.status.textContent = '';
    try {
      await this.send(editor, 'tag-create', { tag, label });
      await this.load(editor);
      return !editor.lifetime.signal.aborted;
    } catch (error: unknown) {
      editor.status.textContent =
        error instanceof Error
          ? translatedError(error.message)
          : t('Could not complete the operation.');
      return false;
    } finally {
      this.busy = editor.add.disabled = false;
    }
  }

  private async send(
    editor: TagEditor,
    operation: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    const result = object(
      await this.controller.request(operation, {
        id: editor.community,
        ...data,
      }),
    );
    keys(result, ['saved']);
    if (result['saved'] !== true) throw new Error('Invalid tag response.');
  }
}
