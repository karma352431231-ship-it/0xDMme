import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  mkdtemp,
  readFile,
  rm,
  realpath,
  writeFile,
  unlink,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import pg from 'pg';
import { AccountError, encode } from '../../src/shared/account/index.ts';
import {
  communityMediaLimits,
  communityMediaPartBytes,
  communityMediaState,
} from '../../src/shared/community-media/index.ts';
import type { CommunityMediaSource } from '../../src/shared/community-media/index.ts';
import { communityMediaBatchParts } from '../../src/shared/community-media/transfer.ts';
import { postState } from '../../src/shared/community-posts/index.ts';
import type { CommunityPost } from '../../src/shared/community-posts/index.ts';
import { Database } from '../../src/server/database/index.ts';
import { CommunityMediaService } from '../../src/server/community-media/index.ts';
import {
  AccountService,
  createAccountHandler,
} from '../../src/server/account/index.ts';
import { DeviceService } from '../../src/server/devices/index.ts';
import { PublicProfileService } from '../../src/server/public-profile/index.ts';
import {
  CommunityService,
  createCommunityHandler,
} from '../../src/server/communities/index.ts';
import { createWebServer } from '../../src/server/web-host/index.ts';
import { readWebConfiguration } from '../../src/server/web-configuration/index.ts';
import { createCommunityAccount } from './community-fixture.ts';
import { verifyCommunityUploadIsolation } from './community-upload-fixture.ts';
import {
  vaultUsage,
  lockContentUsage,
} from '../../src/server/database/vault-quota.ts';
import {
  publicModerationNotice,
  publicModerationRetentionMs,
} from '../../src/shared/public-moderation/index.ts';
import { publicProfileBody } from '../../src/shared/public-profile/index.ts';
import { sign } from '../../src/shared/devices/index.ts';
import {
  PublicMediaService,
  createPublicMediaHandler,
} from '../../src/server/public-media/index.ts';
import { publicPostMediaPath } from '../../src/shared/public-media/index.ts';
import { feedFilter } from '../../src/shared/community-discovery/index.ts';
import {
  PublicModerationScanner,
  PublicModerationWorker,
  publicModerationBinding,
  publicModerationRetargeting,
} from '../../src/server/public-moderation/index.ts';
import { readMediaRuntime } from '../../src/server/community-media/index.ts';

function firstMedia(post: CommunityPost | undefined): string | undefined {
  return post?.media?.[0]?.id;
}

await test('community media: real chain, authorization, atomic binding, capacity and cleanup', async (t) => {
  const ffmpeg = process.env['HASH_TALK_MEDIA_FFMPEG'],
    ffprobe = process.env['HASH_TALK_MEDIA_FFPROBE'];
  if (!ffmpeg || !ffprobe) {
    t.skip(
      'Configure os executáveis FFmpeg/ffprobe para a integração real. CI configura ambos.',
    );
    return;
  }
  const config = readWebConfiguration(process.env);
  if (!new URL(config.databaseUrl).pathname.startsWith('/hash_talk_test'))
    throw new Error('Banco exclusivo de teste necessário.');
  const root = await realpath(
      await mkdtemp(join(tmpdir(), '0xdmme-community-integration-')),
    ),
    db = new Database(config.databaseUrl),
    inspector = new pg.Client({ connectionString: config.databaseUrl });
  const media = new CommunityMediaService({
    store: db.communityMedia,
    directory: root,
    environment: process.env,
  });
  const origin = 'http://127.0.0.1:45125',
    account = new AccountService({ store: db.authentication, origin }),
    devices = new DeviceService(db.devices),
    profiles = new PublicProfileService(db.publicProfiles, db.devices);
  const communities = new CommunityService(
    db.communities,
    db.devices,
    db.communityPosts,
    { media },
  );
  // Posts need a title and a tag; fixtures use the community's first tag.
  const firstTag = async (community: string) =>
    (await communities.tags(community, null)).items[0]!.id;
  const accounts: string[] = [],
    addresses: string[] = [],
    publicOwners: string[] = [],
    id = crypto.randomUUID(),
    other = crypto.randomUUID();
  const host = createWebServer({
    origin,
    assets: new Map(),
    database: db,
    objects: { healthy: () => Promise.resolve(true) },
    communities: createCommunityHandler({
      read: (id) => communities.read(id),
      list: (after) => communities.list(after),
      post: (id, post) => communities.post(id, post),
    }),
    account: createAccountHandler({ origin, service: account, communities }),
  });
  await db.migrate();
  await inspector.connect();
  assert.equal(
    (
      await inspector.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM hash_talk.community_media',
      )
    ).rows[0]?.count,
    0,
    'Esta fixture usa outro diretório de objetos; isole o banco de mídia antes do teste.',
  );
  await media.initialize();
  t.after(async () => {
    await host.close();
    await media.close();
    await inspector.query(
      'DELETE FROM hash_talk.community_media WHERE community_id=ANY($1::uuid[])',
      [[id, other]],
    );
    await inspector.query(
      'DELETE FROM hash_talk.public_moderation WHERE owner=ANY($1::uuid[])',
      [publicOwners],
    );
    await inspector.query(
      'DELETE FROM hash_talk.communities WHERE id=ANY($1::uuid[])',
      [[id, other]],
    );
    for (const table of [
      'device_events',
      'device_directories',
      'login_sessions',
      'login_devices',
    ])
      await inspector.query(
        `DELETE FROM hash_talk.${table} WHERE account_id=ANY($1::uuid[])`,
        [accounts],
      );
    await inspector.query(
      'DELETE FROM hash_talk.accounts WHERE id=ANY($1::uuid[])',
      [accounts],
    );
    await inspector.query(
      'DELETE FROM hash_talk.login_challenges WHERE address=ANY($1::text[])',
      [addresses],
    );
    await inspector.end();
    await db.close();
    await rm(root, { recursive: true, force: true });
  });
  await new Promise<void>((resolve, reject) => {
    host.server.once('error', reject);
    host.server.listen(45125, '127.0.0.1', resolve);
  });
  const make = () =>
      createCommunityAccount({
        account,
        devices,
        profiles,
        communities,
        accounts,
        addresses,
      }),
    author = await make(),
    outsider = await make();
  const authorProfile = await author.publicIdentity(
    `m9_${crypto.randomUUID().slice(0, 8)}`,
  );
  const outsiderProfile = await outsider.publicIdentity(
    `m9_${crypto.randomUUID().slice(0, 8)}`,
  );
  publicOwners.push(authorProfile.id, outsiderProfile.id);
  for (const community of [id, other])
    await author.operate('create', {
      classification: { nsfw: false, topics: ['meme'] },
      id: community,
      meta: {
        name: `Mídia sintética ${community}`,
        description: '',
        rules: '',
      },
    });
  const run = promisify(execFile),
    photo = join(root, 'fixture.png'),
    gif = join(root, 'fixture.gif'),
    video = join(root, 'fixture.mp4');
  await run(ffmpeg, [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=red:s=64x64',
    '-frames:v',
    '1',
    photo,
  ]);
  await run(ffmpeg, [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=s=96x64:r=20:d=1',
    '-vf',
    'format=rgb8',
    gif,
  ]);
  await run(ffmpeg, [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=s=320x240:r=60:d=2',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=2',
    '-c:v',
    'libx264',
    '-threads',
    '4',
    '-c:a',
    'aac',
    '-shortest',
    video,
  ]);
  const bytes = await readFile(photo);
  const descriptor = (
    kind: CommunityMediaSource['kind'],
    data: Uint8Array,
  ): CommunityMediaSource => ({
    id: crypto.randomUUID(),
    kind,
    bytes: data.length,
    hash: createHash('sha256').update(data).digest('hex'),
  });
  const input = descriptor('photo', bytes),
    bad = (status: number) => (error: unknown) =>
      error instanceof AccountError && error.status === status;
  const state = (media: string) =>
    author.operate('media-status', { id, media }).then(communityMediaState);
  const reserve = (source: CommunityMediaSource) =>
    author.operate('media-reserve', { id, source }).then(communityMediaState);
  async function httpOperation(
    actor: typeof author,
    operation: string,
    payload: Record<string, unknown>,
  ): Promise<unknown> {
    const response = await fetch(
      `${origin}/api/account/communities/${operation}`,
      {
        method: 'POST',
        headers: {
          Origin: origin,
          'Content-Type': 'application/json',
          'X-Hash-Talk-CSRF': actor.login.session.csrf,
          Cookie: `hash-talk-session=${actor.login.sessionToken}`,
        },
        body: JSON.stringify(await actor.proof(operation, payload)),
      },
    );
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  }
  async function ready(source: CommunityMediaSource, data: Uint8Array) {
    await reserve(source);
    for (
      let index = 0;
      index < Math.ceil(data.length / communityMediaPartBytes);
      index++
    )
      await author.operate('media-part', {
        id,
        media: source.id,
        index,
        bytes: encode(
          data.subarray(
            index * communityMediaPartBytes,
            (index + 1) * communityMediaPartBytes,
          ),
        ),
      });
    await author.operate('media-finish', { id, media: source.id });
    let current = await state(source.id);
    const deadline = Date.now() + 15000;
    while (current.status === 'processing' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      current = await state(source.id);
    }
    assert.equal(
      current.status,
      'ready',
      current.error ?? 'Preparação incompleta',
    );
    return current;
  }
  const usage = () => vaultUsage(inspector, author.login.session.accountId),
    before = await usage();
  const post = crypto.randomUUID();
  await t.test(
    'an occupied upload service leaves private, group and handle chat routes available',
    async (test) => {
      await verifyCommunityUploadIsolation(test, {
        db,
        databaseUrl: config.databaseUrl,
        origin,
        root,
        account,
        profiles,
        actor: author,
        peer: outsiderProfile,
        community: id,
        source: descriptor('photo', bytes),
        bytes,
      });
    },
  );

  await t.test(
    'HTTP upload and preparation, idempotent resend and restricted reads',
    async () => {
      await reserve(input);
      await reserve(input);
      const payload = { id, media: input.id, index: 0, bytes: encode(bytes) };
      const response = await httpOperation(author, 'media-part', payload);
      assert.equal(communityMediaState(response).received, 1);
      await author.operate('media-part', payload);
      await assert.rejects(
        author.operate('media-part', {
          ...payload,
          bytes: encode(Buffer.alloc(bytes.length, 1)),
        }),
        bad(409),
      );
      await assert.rejects(
        outsider.operate('media-status', { id, media: input.id }),
        bad(404),
      );
      const current = await ready(input, bytes);
      assert.equal(current.result?.width, 64);
      assert.ok(current.result?.thumbnailBytes);
      const result = await author.operate('media-get', {
        id,
        media: input.id,
        index: 0,
        thumbnail: false,
      });
      assert.ok(result);
      const thumb = await author.operate('media-get', {
        id,
        media: input.id,
        index: 0,
        thumbnail: true,
      });
      assert.ok(thumb);
      const anonymous = await fetch(
        `${origin}/api/communities/${id}/media/${input.id}`,
      );
      assert.equal(anonymous.status, 404);
      assert.equal(await usage(), before);
    },
  );
  await t.test(
    'upload finalization cannot block media while waiting for post accounting',
    async () => {
      await media.clean();
      await inspector.query(
        'UPDATE hash_talk.community_media SET charge=charge+1 WHERE id=$1',
        [input.id],
      );
      await inspector.query('BEGIN');
      await lockContentUsage(inspector);
      const settled = db.communityMedia.settled(input.id);
      void settled.catch(() => undefined); // Awaited below after releasing the test transaction.
      try {
        let waiting = false;
        for (let attempt = 0; attempt < 30; attempt++) {
          const result = await inspector.query<{ waiting: boolean }>(
            'SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND pg_backend_pid()=ANY(pg_blocking_pids(pid))) AS waiting',
          );
          waiting = result.rows[0]!.waiting;
          if (waiting) break;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.ok(waiting, 'Finalização realmente concorrente à admissão.');
        await inspector.query(
          'SELECT id FROM hash_talk.community_media WHERE id=$1 FOR UPDATE NOWAIT',
          [input.id],
        );
      } finally {
        await inspector.query('ROLLBACK');
        await settled;
      }
    },
  );
  await t.test(
    'HTTP transfers 100 MB with ordered video batches and serves another user at the same address',
    async () => {
      // Synthetic bytes exercise durable transport, without decoding a fake video.
      const data = Buffer.alloc(communityMediaLimits.video.source, 9),
        candidate = descriptor('video', data),
        second = descriptor('photo', bytes),
        parts = Math.ceil(data.length / communityMediaPartBytes);
      await httpOperation(author, 'media-reserve', { id, source: candidate });
      const position = { id, media: candidate.id };
      const part = (index: number) =>
        encode(
          data.subarray(
            index * communityMediaPartBytes,
            (index + 1) * communityMediaPartBytes,
          ),
        );
      assert.deepEqual(
        await httpOperation(author, 'media-parts-policy', position),
        { parts: communityMediaBatchParts },
      );
      await httpOperation(author, 'media-part', {
        ...position,
        index: 0,
        bytes: part(0),
      });
      await assert.rejects(
        outsider.operate('media-parts', {
          ...position,
          index: 1,
          parts: [part(1), part(2)],
        }),
        bad(404),
      );
      await assert.rejects(
        author.operate('media-parts', {
          ...position,
          index: 2,
          parts: [part(2), part(3)],
        }),
        bad(409),
      );
      await assert.rejects(
        author.operate('media-parts', {
          ...position,
          index: 1,
          parts: [part(1), encode(Uint8Array.of(1))],
        }),
        bad(400),
      );
      assert.equal((await state(candidate.id)).received, 2);
      await assert.rejects(
        author.operate('media-parts', {
          ...position,
          index: 1,
          parts: [encode(new Uint8Array(communityMediaPartBytes)), part(2)],
        }),
        bad(409),
      );
      for (let index = 1; index < parts; index += communityMediaBatchParts) {
        const end = Math.min(parts, index + communityMediaBatchParts);
        const payload = { ...position, index };
        const result =
          end - index === 1
            ? await httpOperation(author, 'media-part', {
                ...payload,
                bytes: part(index),
              })
            : await httpOperation(author, 'media-parts', {
                ...payload,
                parts: Array.from({ length: end - index }, (_, offset) =>
                  part(index + offset),
                ),
              });
        assert.equal(communityMediaState(result).received, end);
      }
      const actual = await readFile(
        join(root, 'community-media', candidate.id, 'part-1'),
      );
      assert.deepEqual(
        actual,
        data.subarray(communityMediaPartBytes, 2 * communityMediaPartBytes),
      );
      await httpOperation(outsider, 'media-reserve', { id, source: second });
      const received = await httpOperation(outsider, 'media-part', {
        id,
        media: second.id,
        index: 0,
        bytes: encode(bytes),
      });
      assert.equal(communityMediaState(received).received, 1);
      await httpOperation(author, 'media-cancel', { id, media: candidate.id });
      await httpOperation(outsider, 'media-cancel', { id, media: second.id });
      await media.clean();
      assert.equal(
        (
          await inspector.query(
            'SELECT 1 FROM hash_talk.community_media WHERE id=ANY($1::uuid[])',
            [[candidate.id, second.id]],
          )
        ).rowCount,
        0,
      );
      assert.equal(await usage(), before);
    },
  );
  await t.test(
    'post without a caption, retries and no public reference, URL or thumbnail',
    async () => {
      const content = {
        title: 'Mídia sintética',
        text: '',
        tags: [await firstTag(id)],
        media: [input.id],
      };
      const created = postState(
        await author.operate('post-create', { id, post, content }),
      );
      assert.deepEqual(created.content?.media, [input.id]);
      await author.operate('post-create', { id, post, content });
      await author.operate('role', {
        id,
        revision: (await communities.read(id)).revision,
        target: outsiderProfile.id,
        moderator: true,
      });
      const review = postState(
        await outsider.operate('post-state', { id, post }),
      );
      assert.equal(review.manager, true);
      assert.equal(review.content, null);
      await author.operate('post-edit', {
        id,
        post,
        revision: created.post.revision,
        content: { ...content, text: 'Legenda sintética' },
      });
      const captionReview = postState(
        await outsider.operate('post-state', { id, post }),
      );
      assert.equal(captionReview.content?.text, 'Legenda sintética');
      assert.equal(captionReview.content?.media, undefined);
      await author.operate('role', {
        id,
        revision: (await communities.read(id)).revision,
        target: outsiderProfile.id,
        moderator: false,
      });
      const value = JSON.stringify(await communities.post(id, post));
      for (const privateValue of [
        input.id,
        input.hash,
        'thumbnailBytes',
        'media_ids',
      ])
        assert.equal(value.includes(privateValue), false);
      await assert.rejects(
        outsider.operate('post-create', {
          id,
          post: crypto.randomUUID(),
          content,
        }),
        bad(403),
      );
      await assert.rejects(
        author.operate('post-create', {
          id: other,
          post: crypto.randomUUID(),
          // Reach the media ownership gate with valid tags for the target community.
          content: { ...content, tags: [await firstTag(other)] },
        }),
        bad(403),
      );
      await assert.rejects(
        author.operate('post-create', {
          id,
          post: crypto.randomUUID(),
          content: { ...content, media: [input.id, input.id] },
        }),
        bad(400),
      );
    },
  );
  await t.test(
    'real GIFs and video; sets, replacements and replies use the common contract',
    async () => {
      const animation = await readFile(gif),
        clip = await readFile(video);
      const gifs = await Promise.all(
        Array.from({ length: 3 }, () =>
          Promise.resolve(descriptor('gif', animation)),
        ),
      );
      for (const item of gifs) await ready(item, animation);
      const reply = crypto.randomUUID();
      await author.operate('reply-create', {
        id,
        parent: post,
        post: reply,
        content: {
          title: '',
          text: '',
          tags: [],
          media: gifs.map((r) => r.id),
        },
      });
      const current = await state(gifs[0]!.id);
      assert.equal(current.result?.seconds, 1);
      assert.equal(current.result?.fps, 20);
      const item = descriptor('video', clip),
        prepared = await ready(item, clip);
      assert.equal(prepared.result?.fps, 30);
      assert.equal(prepared.result?.type, 'video/mp4');
      const revision = (await communities.post(id, post)).revision;
      await assert.rejects(
        author.operate('post-edit', {
          id,
          post,
          revision,
          content: {
            title: 'Mídia sintética',
            text: 'Test',
            tags: [await firstTag(id)],
            media: [input.id, item.id],
          },
        }),
        bad(400),
      );
      const changed = postState(
        await author.operate('post-edit', {
          id,
          post,
          revision,
          content: {
            title: 'Mídia sintética',
            text: '',
            tags: [await firstTag(id)],
            media: [item.id],
          },
        }),
      );
      await media.clean();
      assert.equal((await state(item.id)).status, 'attached');
      await assert.rejects(state(input.id), bad(404));
      await author.operate('post-delete', {
        id,
        post,
        revision: changed.post.revision,
      });
      await media.clean();
      await assert.rejects(state(item.id), bad(404));
      assert.equal(await usage(), before);
    },
  );
  await t.test(
    'expiration cleans only unbound uploads; failure never becomes ready',
    async () => {
      const invalid = descriptor(
        'photo',
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
      );
      await reserve(invalid);
      await author.operate('media-part', {
        id,
        media: invalid.id,
        index: 0,
        bytes: encode(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')),
      });
      await author.operate('media-finish', { id, media: invalid.id });
      let failed = await state(invalid.id);
      while (failed.status === 'processing') {
        await new Promise((resolve) => setTimeout(resolve, 25));
        failed = await state(invalid.id);
      }
      assert.equal(failed.status, 'uploading');
      assert.ok(failed.error);
      assert.equal(failed.result, null);
      await inspector.query(
        "UPDATE hash_talk.community_media SET expires_at=now()-interval '1 day' WHERE community_id=$1",
        [id],
      );
      await media.clean();
      await assert.rejects(state(invalid.id), bad(404));
      const attached = await inspector.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM hash_talk.community_media WHERE community_id=$1 AND status='attached'",
        [id],
      );
      assert.equal(attached.rows[0]?.count, 3);
    },
  );
  await t.test(
    'analysis binds result and thumbnail; disposal preserves author text and deleted original keeps the reply restricted',
    async () => {
      const attached = await inspector.query<{
        id: string;
        post_id: string;
        moderation_review: string;
        created_at: Date;
      }>(
        "SELECT id,post_id,moderation_review,created_at FROM hash_talk.community_media WHERE community_id=$1 AND status='attached' ORDER BY id",
        [id],
      );
      assert.equal(attached.rows.length, 3);
      const model = { hash: 'b'.repeat(64), runtime: 'isolated-contract-test' },
        jobs = [];
      for (let i = 0; i < 3; i++) {
        const job = await db.publicModeration.claim(model);
        assert.ok(job);
        const candidate = await db.communityMedia.moderationCandidate(job);
        assert.ok(candidate);
        const row = attached.rows.find((item) => item.id === job.target);
        assert.ok(row);
        assert.equal(job.owner, authorProfile.id);
        assert.equal(job.id, row.moderation_review);
        assert.equal(
          candidate.resultHash,
          createHash('sha256')
            .update(
              await readFile(
                join(root, 'community-media', candidate.id, 'result'),
              ),
            )
            .digest('hex'),
        );
        assert.equal(
          candidate.thumbnailHash,
          createHash('sha256')
            .update(
              await readFile(
                join(root, 'community-media', candidate.id, 'thumbnail'),
              ),
            )
            .digest('hex'),
        );
        const stored = await inspector.query<{
          created_at: Date;
          expires_at: Date;
        }>(
          'SELECT created_at,expires_at FROM hash_talk.public_moderation WHERE id=$1',
          [job.id],
        );
        assert.equal(
          stored.rows[0]!.created_at.getTime(),
          row.created_at.getTime(),
        );
        assert.equal(
          stored.rows[0]!.expires_at.getTime() - row.created_at.getTime(),
          publicModerationRetentionMs,
        );
        await db.publicModeration.finish(
          job,
          {
            ...job,
            frames: 21,
            expectedFrames: 21,
            verdict: i === 0 ? 'hold' : 'allow',
          },
          (client, review) => db.communityMedia.bindModeration(client, review),
        );
        jobs.push(job);
      }
      const held = jobs[0]!,
        approved = jobs[1]!;
      await inspector.query(
        "UPDATE hash_talk.public_moderation SET created_at=now()-interval '8 days',expires_at=now()-interval '1 day' WHERE id=ANY($1::uuid[])",
        [[held.id, approved.id]],
      );
      const failure = join(root, 'community-media', held.target, 'unexpected');
      await writeFile(failure, 'fixture de falha');
      const globalUsage = async () =>
        Number(
          (
            await inspector.query<{ bytes: string }>(
              'SELECT used_bytes::text AS bytes FROM hash_talk.content_usage WHERE singleton',
            )
          ).rows[0]!.bytes,
        );
      const before = await globalUsage(),
        charge = Number(
          (
            await inspector.query<{ charge: string }>(
              'SELECT charge::text AS charge FROM hash_talk.community_media WHERE id=$1',
              [held.target],
            )
          ).rows[0]!.charge,
        );
      await assert.rejects(media.clean(), /Invalid object/);
      assert.equal(await globalUsage(), before);
      assert.equal(
        (
          await inspector.query<{ status: string }>(
            'SELECT status FROM hash_talk.public_moderation WHERE id=$1',
            [held.id],
          )
        ).rows[0]!.status,
        'discarding',
      );
      await unlink(failure);
      await media.clean();
      assert.equal(before - (await globalUsage()), charge);
      await assert.rejects(state(held.target), bad(404));
      await assert.rejects(
        reserve({ ...descriptor('gif', await readFile(gif)), id: held.target }),
        bad(409),
      );
      assert.equal((await state(approved.target)).status, 'attached');
      const body = { directory: author.directory, payload: { after: null } };
      const notices = await profiles.operate(
        'moderation-notices',
        author.login.session,
        {
          ...body,
          signature: await sign(
            author.identity.signing,
            publicProfileBody(
              author.login.session.accountId,
              author.login.session.deviceId,
              'moderation-notices',
              body,
            ),
          ),
        },
      );
      assert.equal(
        notices.map(publicModerationNotice).find((item) => item.id === held.id)
          ?.status,
        'expired',
      );
      const reply = attached.rows[0]!.post_id,
        current = postState(
          await author.operate('post-state', { id, post: reply }),
        );
      assert.ok(current.content);
      const edited = postState(
        await author.operate('post-edit', {
          id,
          post: reply,
          revision: current.post.revision,
          content: {
            ...current.content,
            text: 'Texto preservado após o descarte.',
          },
        }),
      );
      assert.equal(edited.content?.text, 'Texto preservado após o descarte.');
      const restricted = await communities.post(id, reply);
      assert.equal(restricted.status, 'removed');
      assert.equal(restricted.text, '');
      assert.equal(restricted.author, null);
      assert.equal(restricted.media?.length ?? 0, 0);
      assert.ok(edited.content);
      assert.ok(edited.content.media);
      const restored = postState(
        await author.operate('post-edit', {
          id,
          post: reply,
          revision: edited.post.revision,
          content: {
            ...edited.content,
            media: edited.content.media.filter((item) => item !== held.target),
          },
        }),
      );
      // The original was deleted above: correcting an attachment cannot reopen its replies.
      assert.equal(restored.post.status, 'removed');
      assert.ok(restored.content);
      assert.ok(restored.content.media);
      assert.equal(restored.content.text, 'Texto preservado após o descarte.');
      assert.equal(restored.content.media.includes(held.target), false);
      assert.equal((await communities.post(id, reply)).text, '');
      assert.equal(
        JSON.stringify(await communities.post(id, reply)).includes(
          approved.target,
        ),
        false,
      );
    },
  );
  await t.test(
    'approved media is public in posts, replies and feed; hiding, corruption and deletion close access to bytes',
    async (publicTest) => {
      const model = { hash: 'b'.repeat(64), runtime: 'isolated-contract-test' },
        accepted = new Database(config.databaseUrl, 3_000_000_000, [model]),
        clip = descriptor('video', await readFile(video)),
        animation = descriptor('gif', await readFile(gif)),
        rootPost = crypto.randomUUID(),
        reply = crypto.randomUUID();
      let publicOrigin = 'http://127.0.0.1';
      const publicFetch = (url: string, options: RequestInit = {}) =>
        fetch(url, { ...options, signal: AbortSignal.timeout(10_000) });
      const publicHost = createWebServer({
        get origin() {
          return publicOrigin;
        },
        assets: new Map(),
        database: accepted,
        objects: { healthy: () => Promise.resolve(true) },
        publicMedia: createPublicMediaHandler(
          new PublicMediaService(
            {
              profiles: accepted.publicProfiles,
              communities: accepted.communities,
              media: accepted.communityMedia,
            },
            root,
          ),
        ),
        communities: createCommunityHandler({
          read: (id) => accepted.communities.read(id),
          list: (after) => accepted.communities.list(after),
          post: (community, id) => accepted.communityPosts.read(community, id),
          postPage: (community, after, tag) =>
            accepted.communityPosts.list(community, after, tag),
          replies: (community, parent, after) =>
            accepted.communityPosts.replies(community, parent, after),
          feed: (filter, after) =>
            accepted.communityDiscovery.feed(filter, after),
        }),
      });
      try {
        await new Promise<void>((resolve, reject) => {
          publicHost.server.once('error', reject);
          publicHost.server.listen(0, '127.0.0.1', resolve);
        });
        const address = publicHost.server.address();
        assert.ok(address && typeof address !== 'string');
        publicOrigin = `http://127.0.0.1:${address.port}`;
        await ready(clip, await readFile(video));
        await author.operate('post-create', {
          id,
          post: rootPost,
          content: {
            title: 'Vídeo sintético',
            text: 'Legenda',
            tags: [await firstTag(id)],
            media: [clip.id],
          },
        });
        await ready(animation, await readFile(gif));
        await author.operate('reply-create', {
          id,
          post: reply,
          parent: rootPost,
          content: {
            title: '',
            text: 'Reply',
            tags: [],
            media: [animation.id],
          },
        });
        const reviews = await inspector.query<{ id: string; target: string }>(
          "SELECT id,target FROM hash_talk.public_moderation WHERE target=ANY($1::uuid[]) AND status='pending'",
          [[clip.id, animation.id]],
        );
        assert.equal(reviews.rows.length, 2);
        for (const job of reviews.rows) {
          assert.equal(
            (
              await publicFetch(
                publicOrigin +
                  `/api/public-media/post-media/${job.target}/${job.id}`,
              )
            ).status,
            job.target === clip.id ? 200 : 404,
          );
        }
        const runtime = readMediaRuntime(process.env);
        assert.ok(runtime);
        const scanner = new PublicModerationScanner({
          runtime,
          directory: root,
          candidates: {
            avatar: () => Promise.resolve(null),
            media: (job) => db.communityMedia.moderationCandidate(job),
          },
          detector: {
            model,
            classifyPrepared: (frames) =>
              Promise.resolve(frames.map(() => 'allow' as const)),
          },
        });
        const worker = new PublicModerationWorker({
          queue: db.publicModeration,
          bind: publicModerationBinding(db),
          runner: scanner,
        });
        try {
          await worker.run();
        } finally {
          await worker.close();
        }
        const scanned = await inspector.query<{
          frames: number;
          status: string;
        }>(
          'SELECT frames,status FROM hash_talk.public_moderation WHERE id=ANY($1::uuid[]) ORDER BY frames',
          [reviews.rows.map((job) => job.id)],
        );
        assert.deepEqual(scanned.rows, [
          { frames: 21, status: 'approved' },
          { frames: 61, status: 'approved' },
        ]);
        const visible = await accepted.communityPosts.read(id, rootPost),
          published = visible.media?.[0];
        assert.ok(published);
        assert.equal(published.id, clip.id);
        assert.equal(
          (await communities.post(id, rootPost)).media,
          undefined,
          'O aplicativo não aceita o modelo simulado.',
        );
        assert.equal(
          firstMedia(
            (await accepted.communityPosts.list(id, null, null)).items.find(
              (p) => p.id === rootPost,
            ),
          ),
          clip.id,
        );
        assert.equal(
          firstMedia(
            (
              await accepted.communityPosts.replies(id, rootPost, null)
            ).items.find((p) => p.id === reply),
          ),
          animation.id,
        );
        const filter = feedFilter({
            scope: 'all',
            order: 'recent',
            period: 'all',
            community: id,
            tag: null,
          }),
          feed = await accepted.communityDiscovery.feed(filter, null);
        assert.equal(
          firstMedia(feed.items.find((p) => p.post.id === rootPost)?.post),
          clip.id,
        );
        const content = await readFile(
            join(root, 'community-media', clip.id, 'result'),
          ),
          path = publicPostMediaPath(published),
          download = await publicFetch(publicOrigin + path);
        assert.equal(download.status, 200);
        assert.equal(download.headers.get('Cache-Control'), 'no-store');
        assert.equal(download.headers.get('Content-Type'), 'video/mp4');
        assert.deepEqual(Buffer.from(await download.arrayBuffer()), content);
        // ON DELETE SET NULL removes the uploader link; accepted public bytes/history remain.
        await inspector.query(
          'UPDATE hash_talk.community_media SET author=NULL WHERE id=$1',
          [clip.id],
        );
        assert.equal((await publicFetch(publicOrigin + path)).status, 200);
        assert.equal(
          firstMedia(await accepted.communityPosts.read(id, rootPost)),
          clip.id,
        );
        await inspector.query(
          'UPDATE hash_talk.community_media SET author=$2 WHERE id=$1',
          [clip.id, authorProfile.id],
        );
        const head = await publicFetch(publicOrigin + path, { method: 'HEAD' });
        assert.equal(head.status, 200);
        assert.equal(
          Number(head.headers.get('Content-Length')),
          content.length,
        );
        assert.equal((await head.arrayBuffer()).byteLength, 0);
        const thumb = await publicFetch(
          publicOrigin + publicPostMediaPath(published, true),
        );
        assert.equal(thumb.status, 200);
        assert.equal(thumb.headers.get('Content-Type'), 'image/png');
        assert.deepEqual(
          Buffer.from(await thumb.arrayBuffer()),
          await readFile(join(root, 'community-media', clip.id, 'thumbnail')),
        );
        const corrupted = Buffer.from(content);
        corrupted[0] = corrupted[0]! ^ 1;
        await writeFile(
          join(root, 'community-media', clip.id, 'result'),
          corrupted,
        );
        assert.equal((await publicFetch(publicOrigin + path)).status, 503);
        await writeFile(
          join(root, 'community-media', clip.id, 'result'),
          content,
        );
        const removal = crypto.randomUUID();
        await author.operate('post-hide', {
          id,
          post: rootPost,
          revision: visible.revision,
          record: removal,
          reason: 'Ensaio local.',
        });
        assert.equal((await publicFetch(publicOrigin + path)).status, 404);
        assert.equal(
          (await accepted.communityPosts.read(id, rootPost)).media,
          undefined,
        );
        await author.operate('post-decide', {
          id,
          post: rootPost,
          revision: (await communities.post(id, rootPost)).revision,
          record: removal,
          decision: 'Restaurado no ensaio.',
          restore: true,
        });
        assert.equal((await publicFetch(publicOrigin + path)).status, 200);
        for (const post of [rootPost, reply])
          await author.operate('post-delete', {
            id,
            post,
            revision: (await communities.post(id, post)).revision,
          });
        assert.equal((await publicFetch(publicOrigin + path)).status, 404);
        await media.clean();
        assert.equal((await publicFetch(publicOrigin + path)).status, 404);
        async function uploadedVideo() {
          const source = descriptor('video', await readFile(video)),
            post = crypto.randomUUID();
          await ready(source, await readFile(video));
          await author.operate('post-create', {
            id,
            post,
            content: {
              title: 'Revisão sintética',
              text: '',
              tags: [await firstTag(id)],
              media: [source.id],
            },
          });
          const pending = await accepted.communityPosts.read(id, post),
            ref = pending.media?.[0];
          assert.ok(ref, 'Vídeo publicado sem esperar a análise.');
          assert.equal(
            (await communities.post(id, post)).media,
            undefined,
            'Sem detector aceito, os bytes reais continuam restritos.',
          );
          return {
            source,
            post,
            ref,
            path: publicOrigin + publicPostMediaPath(ref),
          };
        }
        async function noticeFor(review: string) {
          const body = {
              directory: author.directory,
              payload: { after: null },
            },
            values = await profiles.operate(
              'moderation-notices',
              author.login.session,
              {
                ...body,
                signature: await sign(
                  author.identity.signing,
                  publicProfileBody(
                    author.login.session.accountId,
                    author.login.session.deviceId,
                    'moderation-notices',
                    body,
                  ),
                ),
              },
            );
          const notice = values
            .map(publicModerationNotice)
            .find((value) => value.id === review);
          assert.ok(notice);
          return notice;
        }
        await publicTest.test(
          'video is public during analysis; rejection, uncertainty and failure revoke access to bytes',
          async () => {
            for (const verdict of ['reject', 'hold', 'failed'] as const) {
              const item = await uploadedVideo();
              for (const suffix of ['', '/thumbnail']) {
                assert.equal(
                  (await publicFetch(item.path + suffix)).status,
                  200,
                );
                assert.equal(
                  (await publicFetch(item.path + suffix, { method: 'HEAD' }))
                    .status,
                  200,
                );
              }
              assert.equal(
                (await noticeFor(item.ref.review)).afterPublication,
                true,
              );
              const job = await db.publicModeration.claim(model);
              assert.ok(job);
              assert.equal(job.id, item.ref.review);
              assert.equal(
                (await publicFetch(item.path)).status,
                200,
                'Ainda visível durante análise.',
              );
              if (verdict === 'failed') await db.publicModeration.fail(job);
              else {
                const evaluation = {
                  verdict,
                  contentHash: job.contentHash,
                  modelHash: job.modelHash,
                  frames: 61,
                  expectedFrames: 61,
                };
                await db.publicModeration.finish(
                  job,
                  evaluation,
                  publicModerationBinding(db),
                );
                const first = await inspector.query<{ warned_at: Date | null }>(
                  'SELECT warned_at FROM hash_talk.public_moderation WHERE id=$1',
                  [job.id],
                );
                await db.publicModeration.finish(
                  job,
                  evaluation,
                  publicModerationBinding(db),
                );
                const repeated = await inspector.query<{
                  warned_at: Date | null;
                }>(
                  'SELECT warned_at FROM hash_talk.public_moderation WHERE id=$1',
                  [job.id],
                );
                assert.deepEqual(
                  repeated.rows,
                  first.rows,
                  'Uma única advertência, mesmo após retry.',
                );
              }
              for (const suffix of ['', '/thumbnail']) {
                assert.equal(
                  (await publicFetch(item.path + suffix)).status,
                  404,
                );
                assert.equal(
                  (await publicFetch(item.path + suffix, { method: 'HEAD' }))
                    .status,
                  404,
                );
              }
              assert.equal(
                (await accepted.communityPosts.read(id, item.post)).media,
                undefined,
              );
              assert.equal(
                firstMedia(
                  (
                    await accepted.communityDiscovery.feed(filter, null)
                  ).items.find((entry) => entry.post.id === item.post)?.post,
                ),
                undefined,
              );
              assert.equal(
                (await noticeFor(job.id)).warning === true,
                verdict === 'reject',
              );
              if (verdict === 'reject') {
                const body = {
                  directory: author.directory,
                  payload: {
                    id: job.id,
                    reason: 'Conteúdo permitido no ensaio.',
                  },
                };
                await profiles.operate(
                  'moderation-appeal',
                  author.login.session,
                  {
                    ...body,
                    signature: await sign(
                      author.identity.signing,
                      publicProfileBody(
                        author.login.session.accountId,
                        author.login.session.deviceId,
                        'moderation-appeal',
                        body,
                      ),
                    ),
                  },
                );
                const resolved = await accepted.publicModeration.operatorReview(
                  {
                    id: job.id,
                    verdict: 'allow',
                    reason: 'Revisão de contrato sintética.',
                    confirmsPermitted: true,
                  },
                  publicModerationBinding(accepted),
                );
                assert.equal(
                  resolved.warning,
                  undefined,
                  'Reversão remove a advertência.',
                );
                assert.equal((await publicFetch(item.path)).status, 200);
              }
              await author.operate('post-delete', {
                id,
                post: item.post,
                revision: (await communities.post(id, item.post)).revision,
              });
              await media.clean();
            }
          },
        );
        await publicTest.test(
          'invalid hash, model and deadline close provisional video; photos never use this release',
          async () => {
            const item = await uploadedVideo(),
              job = await db.publicModeration.claim(model);
            assert.ok(job);
            assert.equal(job.id, item.ref.review);
            await inspector.query(
              "UPDATE hash_talk.public_moderation SET runtime='unaccepted' WHERE id=$1",
              [job.id],
            );
            assert.equal((await publicFetch(item.path)).status, 404);
            await inspector.query(
              'UPDATE hash_talk.public_moderation SET runtime=$2,content_hash=$3 WHERE id=$1',
              [job.id, model.runtime, '0'.repeat(64)],
            );
            assert.equal((await publicFetch(item.path)).status, 404);
            await inspector.query(
              "UPDATE hash_talk.public_moderation SET content_hash=$2,created_at=now()-interval '8 days',expires_at=now()-interval '1 day' WHERE id=$1",
              [job.id, job.contentHash],
            );
            assert.equal((await publicFetch(item.path)).status, 404);
            await media.clean();
            assert.equal((await noticeFor(job.id)).warning, undefined);
            const image = descriptor('photo', await readFile(photo)),
              post = crypto.randomUUID();
            await ready(image, await readFile(photo));
            await author.operate('post-create', {
              id,
              post,
              content: {
                title: 'Foto sintética',
                text: '',
                tags: [await firstTag(id)],
                media: [image.id],
              },
            });
            const review = await inspector.query<{ id: string }>(
              'SELECT id FROM hash_talk.public_moderation WHERE target=$1',
              [image.id],
            );
            const photoReview = review.rows[0]!.id;
            // Even a wrongly flagged review cannot open photo bytes through the video gate.
            await inspector.query(
              "UPDATE hash_talk.public_moderation SET publication_phase='after' WHERE id=$1",
              [photoReview],
            );
            assert.equal(
              (await accepted.communityPosts.read(id, post)).media,
              undefined,
            );
            assert.equal(
              (
                await publicFetch(
                  publicOrigin +
                    `/api/public-media/post-media/${image.id}/${photoReview}`,
                )
              ).status,
              404,
            );
            await author.operate('post-delete', {
              id,
              post,
              revision: (await communities.post(id, post)).revision,
            });
            await media.clean();
          },
        );
        await publicTest.test(
          'new policy preserves provisional video without reopening rejected video',
          async () => {
            for (const rejected of [false, true]) {
              const item = await uploadedVideo();
              if (rejected) {
                const job = await db.publicModeration.claim(model);
                assert.ok(job);
                assert.equal(job.id, item.ref.review);
                await db.publicModeration.finish(
                  job,
                  {
                    verdict: 'reject',
                    contentHash: job.contentHash,
                    modelHash: job.modelHash,
                    frames: 61,
                    expectedFrames: 61,
                  },
                  publicModerationBinding(db),
                );
              }
              await inspector.query(
                "UPDATE hash_talk.public_moderation SET policy='0xdmme-public-explicit-v1' WHERE id=$1",
                [item.ref.review],
              );
              await db.publicModeration.upgrade(
                publicModerationRetargeting(db),
              );
              assert.equal(
                firstMedia(await accepted.communityPosts.read(id, item.post)),
                rejected ? undefined : item.source.id,
              );
              assert.equal(
                (await publicFetch(item.path)).status,
                404,
                'A revisão substituída nunca abre os bytes.',
              );
              assert.equal(
                (await noticeFor(item.ref.review)).warning === true,
                rejected,
              );
              if (rejected) {
                const state = postState(
                  await author.operate('post-state', { id, post: item.post }),
                );
                assert.ok(state.content);
                await author.operate('post-edit', {
                  id,
                  post: item.post,
                  revision: state.post.revision,
                  content: {
                    ...state.content,
                    text: 'Legenda editada após a recusa.',
                  },
                });
                assert.equal(
                  (await accepted.communityPosts.read(id, item.post)).media,
                  undefined,
                  'Editar a legenda não reabre um vídeo já recusado.',
                );
              }
              await author.operate('post-delete', {
                id,
                post: item.post,
                revision: (await communities.post(id, item.post)).revision,
              });
              await media.clean();
            }
          },
        );
      } finally {
        try {
          // A failed listen must remain the reported error, rather than its cleanup.
          if (publicHost.server.listening) await publicHost.close();
        } finally {
          await accepted.close();
        }
      }
    },
  );
  await t.test(
    'reservation rejects insufficient capacity with rollback and releases only after collection',
    async () => {
      const usage = await inspector.query<{ bytes: string }>(
        'SELECT used_bytes::text AS bytes FROM hash_talk.content_usage WHERE singleton',
      );
      const limited = new Database(
        config.databaseUrl,
        Number(usage.rows[0]!.bytes) + 10,
      );
      try {
        const authority = {
            session: author.login.session,
            directory: author.directory,
          },
          candidate = descriptor('video', await readFile(video));
        await assert.rejects(
          limited.communityMedia.reserve(authority, id, candidate),
          bad(503),
        );
        assert.equal(
          (
            await inspector.query(
              'SELECT 1 FROM hash_talk.community_media WHERE id=$1',
              [candidate.id],
            )
          ).rowCount,
          0,
        );
      } finally {
        await limited.close();
      }
    },
  );
  await t.test(
    'old reservation expands the result atomically; insufficient capacity preserves bytes and retry cannot duplicate charges',
    async () => {
      const data = await readFile(video),
        candidate = descriptor('video', data);
      await reserve(candidate);
      await author.operate('media-part', {
        id,
        media: candidate.id,
        index: 0,
        bytes: encode(data),
      });
      const authority = {
        session: author.login.session,
        directory: author.directory,
      };
      const oldCharge = candidate.bytes * 2 + 25_000_000 + 96_000 + 32_768;
      await inspector.query(
        'UPDATE hash_talk.community_media SET charge=$2 WHERE id=$1',
        [candidate.id, oldCharge],
      );
      const globalUsage = async () =>
        Number(
          (
            await inspector.query<{ bytes: string }>(
              'SELECT used_bytes::text AS bytes FROM hash_talk.content_usage WHERE singleton',
            )
          ).rows[0]!.bytes,
        );
      const beforeUpgrade = await globalUsage();
      const limited = new Database(
        config.databaseUrl,
        beforeUpgrade + 74_999_999,
      );
      const input = {
        community: id,
        id: candidate.id,
        index: null,
        hash: null,
      };
      try {
        await assert.rejects(
          limited.communityMedia.begin(authority, input),
          bad(503),
        );
        const row = await inspector.query<{
          charge: string;
          writer: string | null;
          count: number;
        }>(
          'SELECT charge::text,writer,cardinality(received) AS count FROM hash_talk.community_media WHERE id=$1',
          [candidate.id],
        );
        assert.equal(Number(row.rows[0]!.charge), oldCharge);
        assert.equal(row.rows[0]!.writer, null);
        assert.equal(row.rows[0]!.count, 1);
        assert.equal(await globalUsage(), beforeUpgrade);
      } finally {
        await limited.close();
      }
      const lease = await db.communityMedia.begin(authority, input);
      assert.ok(lease.writer);
      assert.equal(await globalUsage(), beforeUpgrade + 75_000_000);
      await db.communityMedia.release(candidate.id, lease.writer);
      const retry = await db.communityMedia.begin(authority, input);
      assert.ok(retry.writer);
      assert.equal(await globalUsage(), beforeUpgrade + 75_000_000);
      await db.communityMedia.release(candidate.id, retry.writer);
      await author.operate('media-cancel', { id, media: candidate.id });
      await media.clean();
    },
  );
  await t.test(
    'persisted parts resume after interruption and cancellation collects without accepting media',
    async () => {
      const data = Buffer.alloc(communityMediaPartBytes + 100, 9),
        candidate = descriptor('video', data);
      await reserve(candidate);
      const authority = {
        session: author.login.session,
        directory: author.directory,
      };
      const lease = await db.communityMedia.begin(authority, {
        community: id,
        id: candidate.id,
        index: 0,
        hash: createHash('sha256')
          .update(data.subarray(0, communityMediaPartBytes))
          .digest('hex'),
      });
      assert.ok(lease.writer);
      await db.communityMedia.resumeInterrupted();
      await author.operate('media-part', {
        id,
        media: candidate.id,
        index: 0,
        bytes: encode(data.subarray(0, communityMediaPartBytes)),
      });
      assert.equal((await state(candidate.id)).received, 1);
      await assert.rejects(
        author.operate('media-finish', { id, media: candidate.id }),
        bad(409),
      );
      await author.operate('media-part', {
        id,
        media: candidate.id,
        index: 1,
        bytes: encode(data.subarray(communityMediaPartBytes)),
      });
      assert.equal((await state(candidate.id)).received, 2);
      await author.operate('media-cancel', { id, media: candidate.id });
      await assert.rejects(state(candidate.id), bad(404));
    },
  );
  await t.test(
    'device revoked between writing and confirmation cannot confirm bytes',
    async () => {
      const candidate = descriptor('photo', bytes);
      await reserve(candidate);
      const authority = {
        session: author.login.session,
        directory: author.directory,
      };
      const lease = await db.communityMedia.begin(authority, {
        community: id,
        id: candidate.id,
        index: 0,
        hash: candidate.hash,
      });
      assert.ok(lease.writer);
      await inspector.query(
        'DELETE FROM hash_talk.login_sessions WHERE account_id=$1',
        [author.login.session.accountId],
      );
      await assert.rejects(
        db.communityMedia.part(authority, {
          community: id,
          id: candidate.id,
          writer: lease.writer,
          hash: candidate.hash,
        }),
        /Session ended or expired/u,
      );
      await db.communityMedia.release(candidate.id, lease.writer);
      assert.equal(
        (
          await inspector.query<{ count: number }>(
            'SELECT cardinality(received) AS count FROM hash_talk.community_media WHERE id=$1',
            [candidate.id],
          )
        ).rows[0]?.count,
        0,
      );
    },
  );
});
