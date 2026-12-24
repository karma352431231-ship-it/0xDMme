import { canonical, digest } from '../../shared/devices/index.ts';
import type { MessagePacket } from '../../shared/messages/index.ts';
import { recoveryKey } from '../../shared/messages/index.ts';
import type { AttachmentContent } from '../../shared/attachments/index.ts';
import type { SocialMedia } from '../../shared/social-media/index.ts';
import { uploadAttachments } from '../attachments/index.ts';
import { ensureMessageRecovery } from '../message-recovery/index.ts';
import { measureSend } from '../chat-sync-diagnostics/index.ts';
import { readSocialDirectory } from './authority.ts';
import type { SocialContext } from './crypto-context.ts';

interface MediaTransmission {
  id: string;
  peer: string;
  text: string;
  media: SocialMedia;
  content: AttachmentContent;
  scope: string;
  packet: MessagePacket | null;
  preserve: (packet: MessagePacket) => Promise<void>;
}
/** Preserves native upload and acceptance while the protected transport owns
 * its signed MLS checkpoint and retry reconciliation. */
export async function transmitSocialMedia(
  context: SocialContext,
  input: MediaTransmission,
): Promise<void> {
  const { api } = context,
    { id, peer, media, content } = input;
  if (
    input.packet &&
    (await api('accepted', { id, hash: await digest(canonical(input.packet)) }))
  )
    return;
  const upload = () =>
    measureSend(
      'upload',
      () =>
        uploadAttachments({
          account: input.scope,
          message: id,
          peer,
          content,
          api: (operation, data) =>
            api(operation, {
              ...data,
              ...(operation === 'attachment-reserve' ? { media } : {}),
            }),
        }),
      id,
    );
  const recipient = await measureSend(
    'recipient-verify',
    () => readSocialDirectory(api, peer),
    id,
  );
  if (context.protected) {
    await context.protected.send({
      id,
      peer,
      peerHistory: recipient.events,
      attachment: content,
      socialMedia: media,
      upload,
    });
    return;
  }
  await upload();
  await publishLegacyMedia(context, input, recipient.events);
}
async function publishLegacyMedia(
  context: SocialContext,
  input: MediaTransmission,
  peerHistory: Awaited<ReturnType<typeof readSocialDirectory>>['events'],
) {
  const { authority, api, machine } = context,
    { id, peer, text, media } = input;
  let packet = input.packet;
  if (
    !packet ||
    packet.senderRevision !== authority.events.length ||
    packet.recipientRevision !== peerHistory.length
  ) {
    const recovery = await api('recovery-peer', { accountId: peer });
    packet = await machine.encrypt({
      authority,
      peerHistory,
      recovery: [
        await ensureMessageRecovery(authority, api),
        recoveryKey(recovery),
      ],
      id,
      text,
      kind: 'attachment',
      socialMedia: media,
    });
    await input.preserve(packet);
  }
  await measureSend('server-publish', () => api('publish', { packet }), id);
}
