import { forgetAttachment } from '../attachments/index.ts';
import { forgetMediaPreview } from '../media-preview/index.ts';
import { removeMessageBatch } from '../message-removal-batch/index.ts';
import { removalFailure } from '../own-removals/index.ts';
import type { PilotConversations } from '../openmls-pilot/index.ts';
import type { VaultAccess } from '../vault-authority/index.ts';
import type { MessageView } from './message-view.ts';
import type { ProtectedHistory } from './protected-history.ts';

/** The protected thread owns visible rows. The signer and current vault
 * authority remain with the existing account turn. */
export function removeProtectedMessages(input: {
  access: VaultAccess;
  history: ProtectedHistory;
  pilot: PilotConversations;
  views: readonly MessageView[];
}) {
  const { access, history, pilot, views } = input;
  return removeMessageBatch(views, async (view) => {
    let account: string | undefined;
    await history.remove(view, () =>
      access.withVault(false, async (authority) => {
        const remove = () =>
          pilot.remove(authority, { id: view.id, hash: view.hash });
        try {
          await remove();
        } catch (error: unknown) {
          if (removalFailure(error) !== 'uncertain') throw error;
          await remove();
        }
        account = authority.session.accountId;
      }),
    );
    if (account && view.kind === 'attachment')
      await Promise.all([
        forgetAttachment(account, view.id),
        forgetMediaPreview(account, view.id),
      ]);
  });
}
