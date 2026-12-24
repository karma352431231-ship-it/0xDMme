import { integer } from '../../shared/vault/index.ts';
import { attachmentContent } from '../../shared/attachments/index.ts';
import {
  downloadAttachment,
  downloadSealedAttachment,
} from '../attachments/index.ts';
import type { LoadTrace } from '../chat-sync-diagnostics/index.ts';
import { networkAvailable } from '../connectivity/index.ts';
import { readMediaPreview, saveMediaPreview } from '../media-preview/index.ts';
import type { MediaPreviews } from '../media-preview/index.ts';
import type { PilotConversations } from '../openmls-pilot/index.ts';
import type { VaultAccess, VaultAuthority } from '../vault-authority/index.ts';
import { localLocator } from '../vault-storage/index.ts';
import type { MessageView } from './message-view.ts';
import type { ProtectedHistory } from './protected-history.ts';

/** Opens files from the currently authenticated protected conversation. */
export class ProtectedMedia {
  private readonly access: VaultAccess;
  private readonly pilot: PilotConversations;
  private readonly history: ProtectedHistory;

  constructor(
    access: VaultAccess,
    pilot: PilotConversations,
    history: ProtectedHistory,
  ) {
    this.access = access;
    this.pilot = pilot;
    this.history = history;
  }

  read(view: MessageView, thumbnail: boolean, diagnostic?: LoadTrace) {
    return this.withFile(view, thumbnail, (authority, file) =>
      downloadAttachment({
        ...file,
        account: authority.session.accountId,
        message: view.id,
        diagnostic,
      }),
    );
  }

  previews(view: MessageView): MediaPreviews {
    return {
      read: () =>
        this.withFile(view, false, (a, { file }) =>
          readMediaPreview(a, {
            scope: a.session.accountId,
            message: view.id,
            file,
            context: view.hash,
          }),
        ),
      save: (bytes) =>
        this.withFile(view, false, (a, { file }) =>
          saveMediaPreview(
            a,
            {
              scope: a.session.accountId,
              message: view.id,
              file,
              context: view.hash,
            },
            bytes,
          ),
        ),
    };
  }

  private async withFile<T>(
    view: MessageView,
    thumbnail: boolean,
    work: (
      authority: VaultAuthority,
      file: Pick<
        Parameters<typeof downloadAttachment>[0],
        'file' | 'thumbnail' | 'image' | 'signal' | 'api' | 'snapshot' | 'guard'
      >,
    ) => Promise<T>,
  ): Promise<T> {
    const captured = this.history.captureMedia(view);
    const { guard, signal } = captured;
    const content = attachmentContent(
      JSON.parse(captured.view.text) as unknown,
    );
    const file = thumbnail ? content.thumbnail : content.file;
    if (!file) throw new Error('Thumbnail missing.');
    const execute = async (authority: VaultAuthority) => {
      guard();
      const request = { authority, message: view.id, id: file.ref.id, signal };
      const api: Parameters<typeof downloadAttachment>[0]['api'] =
        authority.offline
          ? null
          : (operation, data) => {
              guard();
              if (operation !== 'attachment-get')
                throw new Error('Invalid protected attachment operation.');
              return this.pilot.media({
                ...request,
                index: integer(data['index'], file.ref.parts.length - 1),
              });
            };
      const result = await work(authority, {
        file,
        thumbnail,
        image: thumbnail || content.image,
        api,
        snapshot: undefined,
        guard,
        signal,
      });
      try {
        if (api) await this.pilot.media(request);
        guard();
        return result;
      } catch (error: unknown) {
        if (result instanceof Uint8Array) result.fill(0);
        throw error;
      }
    };
    if (networkAvailable()) return this.access.withVault(false, execute);
    const locator = await localLocator();
    if (!locator) throw new Error('Local copy not authorized.');
    return this.access.withLocalVault(locator, execute);
  }
}

/** Backup export uses the authenticated descriptor and retains its exact encrypted bytes. */
export async function downloadProtectedBackupMedia(
  pilot: PilotConversations,
  input: {
    authority: VaultAuthority;
    view: MessageView;
    thumbnail: boolean;
    guard: () => void;
  },
): Promise<Uint8Array<ArrayBuffer>> {
  const { authority, view, thumbnail, guard } = input;
  const content = attachmentContent(JSON.parse(view.text) as unknown);
  const file = thumbnail ? content.thumbnail : content.file;
  if (!file) throw new Error('Thumbnail missing.');
  const signal = AbortSignal.timeout(120000);
  const request = { authority, message: view.id, id: file.ref.id, signal };
  const api = (operation: string, data: Record<string, unknown>) => {
    guard();
    if (operation !== 'attachment-get')
      throw new Error('Invalid protected attachment operation.');
    return pilot.media({
      ...request,
      index: integer(data['index'], file.ref.parts.length - 1),
    });
  };
  const transfer = {
    account: authority.session.accountId,
    message: view.id,
    file,
    thumbnail,
    image: thumbnail || content.image,
    api,
    snapshot: undefined,
    guard,
    signal,
  };
  await pilot.media(request);
  const opened = await downloadAttachment(transfer);
  opened.fill(0);
  const bytes = await downloadSealedAttachment(transfer);
  try {
    await pilot.media(request);
    guard();
    return bytes;
  } catch (error) {
    bytes.fill(0);
    throw error;
  }
}
