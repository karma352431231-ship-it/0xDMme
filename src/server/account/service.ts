import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import {
  challengeMessage,
  loginIdentity,
  verifyChallenge,
} from './signature.ts';
import {
  canonicalAddress,
  ecosystem,
} from '../../shared/wallet-identity/index.ts';
import {
  AccountError,
  boundedText,
  displayName,
  keys,
  object,
  profileEnvelope,
  uuid,
} from '../../shared/account/index.ts';
import type {
  AccountSession,
  EncryptedProfile,
} from '../../shared/account/index.ts';
import type { AuthenticationStore } from '../database/index.ts';
import { walletApprovalRequest } from '../../shared/wallet-approval/index.ts';
import { LoginOpening } from './opening.ts';
import type { WalletRecovery } from '../../shared/wallet-recovery/index.ts';
import type { SignedInDevice } from '../../shared/account-activity/index.ts';
import { signaturesRequired } from '../../shared/account-wallets/index.ts';
import { SecondWalletGate } from './second-wallet.ts';

export const challengeSeconds = 300;
/** A session does not end by age while it is used: each restore extends it
 * to this lifetime, which matches the cookie lifetime browsers allow. */
export const sessionSeconds = 400 * 24 * 60 * 60;
/** Bounds extension writes to one per session per day. */
export const sessionRenewalSeconds = 24 * 60 * 60;

export function tokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function token(): string {
  return randomBytes(32).toString('hex');
}

function validatedEcosystem(value: unknown) {
  try {
    return ecosystem(value);
  } catch {
    throw new AccountError(400, 'Invalid ecosystem.');
  }
}

/** Tells an account's own sessions which message formats the server accepts. */
interface ProtectedAccountList {
  includes(accountId: string): boolean;
}

export class AccountService {
  private readonly store: AuthenticationStore;
  private readonly origin: string;
  private readonly protectedAccounts: ProtectedAccountList | undefined;
  readonly opening: LoginOpening;
  private readonly secondWallet = new SecondWalletGate();
  constructor(options: {
    store: AuthenticationStore;
    origin: string;
    protectedAccounts?: ProtectedAccountList;
  }) {
    this.store = options.store;
    this.protectedAccounts = options.protectedAccounts;
    this.origin = options.origin;
    this.opening = new LoginOpening(options.origin);
  }

  async challenge(input: unknown) {
    return this.issueChallenge(loginIdentity(input));
  }

  private async issueChallenge(
    identity: ReturnType<typeof loginIdentity>,
    handoffHash?: string,
    deadline?: Date,
  ) {
    const { deviceId } = identity;
    const id = randomUUID();
    const browserToken = token();
    const now = new Date();
    const expiresAt =
      deadline ?? new Date(now.getTime() + challengeSeconds * 1000);
    const message = challengeMessage({
      ...identity,
      origin: this.origin,
      handoff: handoffHash !== undefined,
      nonce: token(),
      issuedAt: now,
      expiresAt,
      id,
      deviceId,
    });
    await this.store.createChallenge({
      id,
      browserHash: tokenHash(browserToken),
      address: canonicalAddress(identity.ecosystem, identity.address),
      ecosystem: identity.ecosystem,
      ...(handoffHash ? { handoffHash } : {}),
      deviceId,
      message,
      expiresAt,
    });
    return { id, message, expiresAt: expiresAt.toISOString(), browserToken };
  }

  /** With three wallets an account is entered by two of them. The first
   * signature spends its challenge and yields a ticket; the second, from a
   * different wallet for the same device, presents it. */
  private async requireSecondWallet(
    challenge: Awaited<ReturnType<AuthenticationStore['claimAttempt']>>,
    ticket: unknown,
  ): Promise<void> {
    const wallet = {
      ecosystem: challenge.ecosystem,
      address: challenge.address,
    };
    const account = await this.store.signInAccount(wallet);
    if (!account || signaturesRequired(account.wallets) === 1) return;
    const signature = {
      accountId: account.accountId,
      deviceId: challenge.deviceId,
      wallet,
    };
    if (ticket === undefined) {
      await this.store.consumeChallenge(challenge);
      throw this.secondWallet.require(signature);
    }
    this.secondWallet.complete(ticket, signature);
  }
  /** Throws `SecondWalletRequired` when the account needs another wallet. */
  async login(input: unknown, browserToken: string, previousToken?: string) {
    const data = object(input);
    keys(data, [
      'id',
      'signature',
      ...(Object.hasOwn(data, 'first') ? ['first'] : []),
    ]);
    const challenge = await this.store.claimAttempt(
      uuid(data['id']),
      tokenHash(browserToken),
    );
    if (challenge.handoffHash)
      throw new AccountError(
        401,
        'Request requires confirmation in the original browser.',
      );
    verifyChallenge(challenge, data['signature'], this.origin);
    await this.requireSecondWallet(challenge, data['first']);
    const sessionToken = token();
    await this.store.finishLogin({
      challenge,
      tokenHash: tokenHash(sessionToken),
      csrf: token(),
      expiresAt: new Date(Date.now() + sessionSeconds * 1000),
      ...(previousToken ? { previousTokenHash: tokenHash(previousToken) } : {}),
    });
    return { sessionToken, session: await this.session(sessionToken) };
  }

  async startHandoff(input: unknown, previousBrowserToken: string) {
    const data = object(input);
    keys(data, [
      'ecosystem',
      'deviceId',
      ...(Object.hasOwn(data, 'opening') ? ['opening'] : []),
    ]);
    const network = validatedEcosystem(data['ecosystem']);
    const deviceId = uuid(data['deviceId']);
    const browserToken = token();
    const expiresAt = new Date(Date.now() + challengeSeconds * 1000);
    const ticket =
      data['opening'] === undefined
        ? token()
        : await this.opening.start(
            tokenHash(browserToken),
            data['opening'],
            expiresAt.getTime(),
          );
    try {
      if (previousBrowserToken) {
        await this.store.cancelHandoff(tokenHash(previousBrowserToken));
        this.opening.cancel(tokenHash(previousBrowserToken));
      }
      await this.store.createHandoff({
        browserHash: tokenHash(browserToken),
        ticketHash: tokenHash(ticket),
        ecosystem: network,
        deviceId,
        expiresAt,
      });
      return { ticket, browserToken, expiresAt: expiresAt.toISOString() };
    } catch (error: unknown) {
      this.opening.cancel(tokenHash(browserToken));
      throw error;
    }
  }
  async handoffChallenge(input: unknown) {
    const data = object(input);
    keys(data, ['ticket', 'address', 'chainId']);
    const hash = tokenHash(this.handoffTicket(data['ticket']));
    const handoff = await this.store.handoffByTicket(hash);
    const identity = loginIdentity({
      address: data['address'],
      chainId: data['chainId'],
      ecosystem: handoff.ecosystem,
      deviceId: handoff.deviceId,
    });
    return this.issueChallenge(identity, hash, handoff.expiresAt);
  }
  async approvalRequest(input: unknown) {
    let request;
    try {
      request = walletApprovalRequest(input);
    } catch {
      throw new AccountError(400, 'Invalid wallet request.');
    }
    const handoff = await this.store.handoffByTicket(tokenHash(request.ticket));
    if (request.ecosystem !== handoff.ecosystem)
      throw new AccountError(401, 'Invalid wallet request.');
    const serverTime = new Date();
    const remaining = handoff.expiresAt.getTime() - serverTime.getTime();
    if (remaining <= 0 || remaining > challengeSeconds * 1000)
      throw new AccountError(401, 'Request expired.');
    return {
      request,
      expiresAt: handoff.expiresAt.toISOString(),
      serverTime: serverTime.toISOString(),
    };
  }
  private handoffTicket(input: unknown): string {
    const value = boundedText(input, 64);
    if (!/^[a-f0-9]{64}$/u.test(value))
      throw new AccountError(400, 'Invalid request.');
    return value;
  }
  async signHandoff(input: unknown, browserToken: string) {
    const data = object(input);
    keys(data, ['ticket', 'id', 'signature']);
    const hash = tokenHash(this.handoffTicket(data['ticket']));
    const challenge = await this.store.claimAttempt(
      uuid(data['id']),
      tokenHash(browserToken),
    );
    if (challenge.handoffHash !== hash)
      throw new AccountError(401, 'Invalid return request.');
    verifyChallenge(challenge, data['signature'], this.origin);
    await this.store.acceptHandoffSignature(challenge, hash);
    return {
      ticket: this.handoffTicket(data['ticket']),
      identity: {
        accountId: await this.store.previewAccountId(challenge),
        address: challenge.address,
        ecosystem: challenge.ecosystem,
      },
    };
  }
  async prepareOpening(
    signed: Awaited<ReturnType<AccountService['signHandoff']>>,
    recovery: (
      accountId: string,
      wallet: { ecosystem: string; address: string },
    ) => Promise<WalletRecovery | null>,
  ) {
    if (!this.opening.expected(signed.ticket)) return null;
    return this.opening.prepare(
      signed.ticket,
      signed.identity,
      await recovery(signed.identity.accountId, signed.identity),
    );
  }
  async handoffStatus(browserToken: string) {
    const state = await this.store.handoffStatus(tokenHash(browserToken));
    return state
      ? {
          ...state,
          address: this.opening.ready(tokenHash(browserToken))
            ? state.address
            : null,
          expiresAt: state.expiresAt.toISOString(),
        }
      : null;
  }
  async cancelHandoff(browserToken: string): Promise<void> {
    await this.store.cancelHandoff(tokenHash(browserToken));
    this.opening.cancel(tokenHash(browserToken));
  }
  async finishHandoff(
    input: unknown,
    browserToken: string,
    previousToken?: string,
  ) {
    const data = object(input);
    keys(data, [
      'address',
      'ecosystem',
      ...(Object.hasOwn(data, 'openingTicket') ? ['openingTicket'] : []),
    ]);
    const network = validatedEcosystem(data['ecosystem']);
    const address = canonicalAddress(network, data['address']);
    const account = await this.store.signInAccount({
      ecosystem: network,
      address,
    });
    // The wallet-return flow carries one wallet's signature only.
    if (account && signaturesRequired(account.wallets) === 2)
      throw new AccountError(
        409,
        'This account needs two wallets to sign in. Open 0xDMme in a browser where both wallets are available.',
      );
    const preferredAccountId = this.opening.confirmation(
      tokenHash(browserToken),
      { address, ecosystem: network },
      data['openingTicket'] === undefined
        ? undefined
        : this.handoffTicket(data['openingTicket']),
    );
    const sessionToken = token();
    await this.store.finishHandoff({
      browserHash: tokenHash(browserToken),
      address,
      ecosystem: network,
      tokenHash: tokenHash(sessionToken),
      csrf: token(),
      expiresAt: new Date(Date.now() + sessionSeconds * 1000),
      ...(preferredAccountId ? { preferredAccountId } : {}),
      ...(previousToken ? { previousTokenHash: tokenHash(previousToken) } : {}),
    });
    const session = await this.session(sessionToken);
    this.opening.bind(tokenHash(browserToken), session);
    return { sessionToken, session };
  }

  async session(sessionToken: string): Promise<AccountSession> {
    const session = await this.store.session(tokenHash(sessionToken));
    return this.protectedAccounts?.includes(session.accountId)
      ? { ...session, protectedMessages: true }
      : session;
  }
  /** Devices signed in to the caller's account. Each restore extends a
   * session to the full lifetime, so its deadline dates its last use. */
  async signedInDevices(sessionToken: string): Promise<SignedInDevice[]> {
    const sessions = await this.store.accountSessions(tokenHash(sessionToken));
    const now = Date.now();
    return sessions.map((session) => ({
      deviceId: session.deviceId,
      lastSeen: new Date(
        Math.min(now, session.expiresAt.getTime() - sessionSeconds * 1000),
      ).toISOString(),
      walletConfirmed: session.walletConfirmed,
      current: session.current,
    }));
  }
  /** Reads the session for an application start and extends it when due.
   * `renewed` tells the transport to issue the cookie again. */
  async restore(
    sessionToken: string,
  ): Promise<{ session: AccountSession; renewed: boolean }> {
    const now = Date.now();
    const renewed = await this.store.renewSession({
      tokenHash: tokenHash(sessionToken),
      expiresAt: new Date(now + sessionSeconds * 1000),
      dueBefore: new Date(
        now + (sessionSeconds - sessionRenewalSeconds) * 1000,
      ),
    });
    return { session: await this.session(sessionToken), renewed };
  }
  async beginLinked(
    source: AccountSession,
    deviceId: string,
    previousToken?: string,
  ) {
    const sessionToken = token();
    await this.store.beginLinked({
      source,
      deviceId: uuid(deviceId),
      tokenHash: tokenHash(sessionToken),
      csrf: token(),
      expiresAt: new Date(Date.now() + sessionSeconds * 1000),
      ...(previousToken ? { previousTokenHash: tokenHash(previousToken) } : {}),
    });
    return { sessionToken, session: await this.session(sessionToken) };
  }

  async authorize(sessionToken: string, csrf: unknown): Promise<void> {
    const session = await this.session(sessionToken);
    if (
      typeof csrf !== 'string' ||
      !/^[0-9a-f]{64}$/u.test(csrf) ||
      !timingSafeEqual(Buffer.from(csrf), Buffer.from(session.csrf))
    )
      throw new AccountError(403, 'Request not authorized.');
  }

  async logout(sessionToken: string): Promise<void> {
    await this.store.logout(tokenHash(sessionToken));
  }

  async rename(sessionToken: string, input: unknown): Promise<AccountSession> {
    const data = object(input);
    keys(data, ['name']);
    await this.store.rename(tokenHash(sessionToken), displayName(data['name']));
    return this.session(sessionToken);
  }

  async profile(sessionToken: string): Promise<EncryptedProfile | null> {
    return this.store.readProfile(tokenHash(sessionToken));
  }

  async saveProfile(sessionToken: string, input: unknown): Promise<void> {
    await this.store.writeProfile(
      tokenHash(sessionToken),
      profileEnvelope(input),
    );
  }
}
