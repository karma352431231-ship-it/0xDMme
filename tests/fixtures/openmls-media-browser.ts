import {
  archiveConversationText,
  readDirectArchive,
} from '../../src/client/openmls-pilot/archive.ts';
import type { OpenMlsBindings } from '../../src/client/openmls-pilot/bindings.ts';
import {
  openProtectedMedia,
  sealProtectedMedia,
} from '../../src/client/openmls-pilot/media.ts';
import { base64, encode, object } from '../../src/shared/account/index.ts';
import {
  attachmentContent,
  chatFileLimit,
  thumbnailLimit,
} from '../../src/shared/attachments/index.ts';
import type { AttachmentContent } from '../../src/shared/attachments/index.ts';
import { canonical } from '../../src/shared/devices/index.ts';
import { pilotSuite } from '../../src/shared/openmls-pilot/index.ts';
import type { ConversationScope } from '../../src/shared/openmls-pilot/index.ts';
import {
  protectedMediaBytes,
  protectedMediaHash,
} from '../../src/shared/openmls-pilot/media.ts';
import { bytesHash } from '../../src/shared/vault/index.ts';

async function syntheticMedia() {
  const original = new Uint8Array(chatFileLimit).fill(0x4a);
  const preview = new Uint8Array(thumbnailLimit).fill(0x3e);
  const file = await sealFile(original, chatFileLimit);
  const thumbnail = await sealFile(preview, thumbnailLimit);
  const [fileHash, thumbnailHash] = await Promise.all([
    bytesHash(original),
    bytesHash(preview),
  ]);
  const content = attachmentContent({
    version: 1,
    name: 'synthetic-fixture.jpg',
    type: 'image/jpeg',
    caption: '\u0001'.repeat(4000),
    image: true,
    file: file.file,
    thumbnail: thumbnail.file,
  });
  return {
    content,
    file: file.bytes,
    thumbnail: thumbnail.bytes,
    fileHash,
    thumbnailHash,
  };
}

async function openMediaBytes(
  media: Awaited<ReturnType<typeof syntheticMedia>>,
  descriptor: AttachmentContent,
): Promise<void> {
  assert(descriptor.thumbnail !== null, 'The original thumbnail is missing.');
  const [file, thumbnail] = await Promise.all([
    openFile(descriptor.file, media.file, chatFileLimit),
    openFile(descriptor.thumbnail, media.thumbnail, thumbnailLimit),
  ]);
  assert((await bytesHash(file)) === media.fileHash, 'The file bytes changed.');
  assert(
    (await bytesHash(thumbnail)) === media.thumbnailHash,
    'The thumbnail bytes changed.',
  );
}

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function refused(work: () => Promise<unknown>, reason: RegExp) {
  try {
    await work();
  } catch (error) {
    if (error instanceof Error && reason.test(error.message)) return;
    throw error;
  }
  throw new Error('The protected media unexpectedly opened.');
}

export async function verifyProtectedMedia(runtime: OpenMlsBindings) {
  const scope: ConversationScope = {
    suite: pilotSuite,
    id: crypto.randomUUID(),
    senderAccount: crypto.randomUUID(),
    senderDevice: crypto.randomUUID(),
    recipientAccount: crypto.randomUUID(),
  };
  const media = await syntheticMedia();
  const attachment = media.content;
  const { block, ticket } = await sealProtectedMedia(scope, attachment);
  const senderId = memberIdentity({
    accountId: scope.senderAccount,
    deviceId: scope.senderDevice,
  });
  const sender = new runtime.DirectDevice(senderId);
  const receiverId = memberIdentity({
    accountId: scope.recipientAccount,
    deviceId: crypto.randomUUID(),
  });
  const receiver = new runtime.DirectDevice(receiverId);
  const senderSeed = crypto.getRandomValues(new Uint8Array(48));
  const recipientSeed = crypto.getRandomValues(new Uint8Array(48));
  try {
    const welcome = sender.start(
      receiver.key_package(),
      receiverId,
      receiver.signing_key(),
    );
    receiver.join(welcome, senderId, sender.signing_key());
    const ciphertext = sender.send(new TextEncoder().encode(ticket));
    const liveTicket = new TextDecoder('utf-8', { fatal: true }).decode(
      receiver.receive_from(ciphertext, senderId, sender.signing_key()),
    );
    const live = await openProtectedMedia({ scope, block, ticket: liveTicket });
    assert(
      canonical(live) === canonical(attachment),
      'Live descriptor changed.',
    );
    await openMediaBytes(media, live);

    const archived = await archiveConversationText({
      runtime,
      sender,
      scope,
      text: ticket,
      archiveKeys: {
        sender: runtime.archive_public_key(senderSeed),
        recipient: runtime.archive_public_key(recipientSeed),
      },
    });
    for (const [accountId, seed] of [
      [scope.senderAccount, senderSeed],
      [scope.recipientAccount, recipientSeed],
    ] as const) {
      const archiveTicket = await readDirectArchive({
        runtime,
        seed,
        senderKey: sender.signing_key(),
        expected: scope,
        record: archived,
        accountId,
      });
      const recovered = await openProtectedMedia({
        scope,
        block,
        ticket: archiveTicket,
      });
      assert(
        canonical(recovered) === canonical(attachment),
        'Archived descriptor changed.',
      );
      await openMediaBytes(media, recovered);
    }

    const serialized = JSON.stringify(block);
    assert(
      !serialized.includes(attachment.name) &&
        !serialized.includes(
          String(object(JSON.parse(ticket) as unknown)['key']),
        ) &&
        !serialized.includes(attachment.file.encryption),
      'A private field was exposed in the upload metadata.',
    );
    const bytes = base64(block.ciphertext, protectedMediaBytes);
    bytes[0] = bytes[0]! ^ 1;
    await refused(
      () =>
        openProtectedMedia({
          scope,
          ticket,
          block: { ...block, ciphertext: encode(bytes) },
        }),
      /does not match the message/u,
    );
    // An authorized sender can make a matching ticket for a different public
    // reference. The decrypted descriptor must still identify the same file.
    const [fileRef, thumbnailRef] = block.refs;
    assert(
      fileRef !== undefined && thumbnailRef !== undefined,
      'The media fixture needs both references.',
    );
    const differentFile = {
      ...block,
      refs: [{ ...fileRef, id: crypto.randomUUID() }, thumbnailRef],
    };
    const unsignedTicket = object(JSON.parse(ticket) as unknown);
    const newTicket = JSON.stringify({
      ...unsignedTicket,
      hash: await protectedMediaHash(differentFile),
    });
    await refused(
      () =>
        openProtectedMedia({ scope, ticket: newTicket, block: differentFile }),
      /upload references do not match/u,
    );
    await refused(
      () =>
        openProtectedMedia({
          scope: { ...scope, recipientAccount: crypto.randomUUID() },
          block,
          ticket,
        }),
      /does not match the message/u,
    );
    await refused(
      () =>
        openProtectedMedia({
          scope,
          ticket,
          block: { ...block, refs: block.refs.slice(1) },
        }),
      /does not match the message/u,
    );
    const wrongBytes = Uint8Array.from(media.file);
    wrongBytes[0] = wrongBytes[0]! ^ 1;
    await refused(
      () => openFile(live.file, wrongBytes),
      /incomplete or tampered/u,
    );
    return {
      independentlyProtectedMediaDescriptor: true,
      maximumFileAndThumbnailSize: true,
      liveRecipientAndBothArchivesOpened: true,
      tamperedDescriptorAndWrongConversationRejected: true,
      tamperedUploadReferencesRejected: true,
      differingPublicAndPrivateReferencesRejected: true,
      tamperedFileRejected: true,
    };
  } finally {
    senderSeed.fill(0);
    recipientSeed.fill(0);
    receiver.free();
    sender.free();
  }
}
import {
  openFile,
  sealFile,
} from '../../src/client/attachment-crypto/index.ts';
import { memberIdentity } from '../../src/client/openmls-pilot/member-identity.ts';
