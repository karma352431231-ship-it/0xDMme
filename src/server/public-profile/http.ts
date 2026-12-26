import { mentionLookup } from './mentions.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { AccountError } from '../../shared/account/index.ts';
import { publicProfile } from '../../shared/public-profile/index.ts';
import type { PublicProfile } from '../../shared/public-profile/index.ts';
import { RequestBudget } from '../request-budget/index.ts';
import { profilePage } from '../../shared/dm-settings/index.ts';
import { profileSummary } from '../../shared/profile-social/index.ts';
import { feedPage } from '../../shared/community-discovery/index.ts';
import { communityPage } from '../../shared/communities/index.ts';
import type { PublicProfileService } from './service.ts';

/** Installed apps refuse unknown fields: the DM choice is sent on request. */
async function profileRead(
  pages: Pick<PublicProfileService, 'summary'> &
    Partial<Pick<PublicProfileService, 'page'>>,
  handle: string,
  query: URLSearchParams,
): Promise<unknown> {
  if (!query.has('dms')) return profileSummary(await pages.summary(handle));
  if (query.get('dms') !== '1' || !pages.page)
    throw new AccountError(400, 'Invalid filters.');
  return profilePage(await pages.page(handle));
}

export function createPublicProfileHandler(
  read: (handle: string) => Promise<PublicProfile>,
  pages?: Pick<PublicProfileService, 'summary' | 'memberships' | 'activity'> &
    Partial<Pick<PublicProfileService, 'page' | 'readById' | 'suggestions'>>,
) {
  const budget = new RequestBudget();
  function send(
    response: ServerResponse,
    status: number,
    data: unknown,
    head: boolean,
  ): void {
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    response.writeHead(status).end(head ? undefined : JSON.stringify(data));
  }
  async function lookup(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const head = request.method === 'HEAD';
    if (request.method !== 'GET' && !head) {
      response.setHeader('Allow', 'GET, HEAD');
      throw new AccountError(405, 'Invalid method.');
    }
    const address = new URL(request.url ?? '', 'http://public.invalid');
    budget.admit(request.socket.remoteAddress ?? 'unknown', false, true);
    const mention = await mentionLookup(address, pages);
    if (mention !== null) {
      send(response, 200, mention, head);
      return;
    }
    const match =
      /^\/api\/public-profiles\/([A-Za-z0-9_]{3,30})(?:\/(page|activity|communities))?$/u.exec(
        address.pathname,
      );
    if (!match?.[1]) throw new AccountError(404, 'Public profile unavailable.');
    send(
      response,
      200,
      await pageRead(match[1], match[2], address.searchParams),
      head,
    );
  }
  async function pageRead(
    handle: string,
    section: string | undefined,
    query: URLSearchParams,
  ): Promise<unknown> {
    const allowed =
      section === 'activity'
        ? ['tab', 'after']
        : section === 'communities'
          ? ['after']
          : section === 'page'
            ? ['dms']
            : [];
    if (
      [...query.keys()].some(
        (key) => !allowed.includes(key) || query.getAll(key).length !== 1,
      )
    )
      throw new AccountError(400, 'Invalid filters.');
    if (!section) return publicProfile(await read(handle));
    if (!pages) throw new AccountError(404, 'Public page unavailable.');
    if (section === 'page') return profileRead(pages, handle, query);
    if (section === 'communities')
      return communityPage(await pages.memberships(handle, query.get('after')));
    return feedPage(
      await pages.activity(
        handle,
        query.get('tab') ?? 'overview',
        query.get('after'),
      ),
    );
  }
  async function handle(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const head = request.method === 'HEAD';
    response.setHeader('Cache-Control', 'no-store');
    try {
      await lookup(request, response);
    } catch (error: unknown) {
      send(
        response,
        error instanceof AccountError ? error.status : 503,
        {
          error:
            error instanceof AccountError
              ? error.message
              : 'Public profile unavailable. Try again.',
        },
        head,
      );
    }
  }
  return { handle, close: () => budget.close() };
}
