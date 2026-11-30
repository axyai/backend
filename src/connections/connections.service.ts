/**
 * A person's connected accounts: which providers this server offers and which are connected, the OAuth round trip that connects one, the tokens it leaves (sealed at rest, refreshed when they run out, never in a response or a log), and disconnecting, which ends Axya's access at the provider as well as here. Connecting needs the plan's `connections` entitlement (Max and Ultra); a provider this server is not configured for says so and offers nothing.
 *
 * The round trip: `start` makes a state value and a PKCE verifier, stores the state's hash with the person, the session, the sealed verifier, and where to return, and answers with the provider's address. The provider sends the browser to the site's own page (`<site>/connect/<provider>`, exactly as registered), which calls `finish` with the code and the state, signed in. `finish` takes the stored state (removing it, so it works once) and refuses unless it exists, has not expired, and belongs to this provider, this person, and this session; then the code and the verifier are exchanged for tokens. A forged, replayed, expired, or borrowed state is refused with one sentence that tells an attacker nothing, and is written to the audit log with which it was.
 */
import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { Request } from 'express';
import { PrismaService } from '../prisma/prisma.service';
import { PlanLimitsService } from '../common/plan-limits.service';
import { AuditService } from '../audit/audit.service';
import { assertChatAccess } from '../common/access/chat-access';
import { assertProjectAccess } from '../common/access/project-access';
import {
  offeredProviders,
  providerConfigured,
  providerCredentials,
  PROVIDERS,
  testSourceExists,
  type ProviderId,
} from './connection-providers';
import {
  isStateValue,
  newPkce,
  newState,
  openToken,
  ProviderError,
  redirectAddress,
  safeReturnPath,
  sealToken,
  STATE_TTL_MS,
  stateId,
  tokenKey,
  type ProviderFailure,
  type TokenSet,
} from './oauth';
import {
  PrismaConnectionsStore,
  type ConnectionRow,
  type ConnectionsStore,
} from './connections.store';
import { guardedHttp, type ProviderAdapter } from './providers/provider';
import { githubAdapter } from './providers/github';
import { driveAdapter } from './providers/drive';
import { dropboxAdapter } from './providers/dropbox';
import { onedriveAdapter } from './providers/onedrive';
import { REQUEST_TOKEN, zoteroAdapter } from './providers/zotero';
import { testSourceAdapter } from './providers/test-source';

/** A library sync's lease, renewed as it works; one older than this was lost to a restart (zotero/zotero-sync.service.ts). */
export const SYNC_LEASE_MS = 10 * 60_000;
/** An access token is refreshed when it has less than this left. */
const REFRESH_MARGIN_MS = 60_000;
/** The key the test source's tokens are sealed under when CONNECTIONS_TOKEN_KEY is not set on a development machine. They open nothing, so the key guards nothing; a real provider never uses it. */
const TEST_SOURCE_KEY = 'axya-test-source-tokens-are-not-secrets';

const STATE_REFUSED =
  'That sign-in could not be finished. Start connecting again.';

export interface Signed {
  id: string;
  email?: string | null;
  session_id?: string | null;
}

export interface SyncView {
  /** syncing, ready, or failed. */
  status: string;
  error: string | null;
  synced_at: Date | null;
  summary: unknown;
}

export interface ProviderView {
  id: ProviderId;
  name: string;
  kinds: readonly string[];
  picks_at_provider: boolean;
  /** False when this server has no credentials for it: the page says so and offers nothing. */
  configured: boolean;
  sees: string;
  /** Synced into the papers library rather than linked to chats and projects (Zotero). */
  library: boolean;
  connected: {
    account: string;
    connected_at: Date;
    /** active, or reconnect once the provider refused a refresh. */
    status: string;
    /** For a provider synced into the library: how the last sync went, or how far the one running has got; null before the first. */
    sync: SyncView | null;
  } | null;
}

@Injectable()
export class ConnectionsService {
  private readonly logger = new Logger(ConnectionsService.name);
  /** The database, replaced in tests. */
  store: ConnectionsStore;
  /** Checks the person may add to the chat or the project a pick is for; replaced in tests. */
  canWrite: (
    userId: string,
    target: { chatId?: string | null; projectId?: string | null },
  ) => Promise<void>;
  /** The provider adapters by id; a test puts fakes here. */
  readonly adapters = new Map<ProviderId, ProviderAdapter>();
  env: NodeJS.ProcessEnv = process.env;
  now: () => Date = () => new Date();
  /** One refresh at a time for each connection on this server: a provider that rotates refresh tokens ends the old one on first use. */
  private readonly refreshing = new Map<string, Promise<string>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly plans: PlanLimitsService,
    @Optional() private readonly audit?: AuditService,
  ) {
    this.store = new PrismaConnectionsStore(prisma);
    this.canWrite = async (userId, target) => {
      if (target.chatId)
        await assertChatAccess(this.prisma, userId, target.chatId, 'write');
      else if (target.projectId)
        await assertProjectAccess(
          this.prisma,
          userId,
          target.projectId,
          'write',
        );
    };
  }

  /** The adapter for a provider this server can use now, or null: not configured, or the test source in production. */
  adapter(provider: ProviderId): ProviderAdapter | null {
    if (provider === 'test' && !testSourceExists(this.env)) return null;
    const given = this.adapters.get(provider);
    if (given) return given;
    if (provider === 'test') return this.keep(testSourceAdapter());
    const credentials = providerCredentials(provider, this.env);
    if (!credentials || !this.key(provider)) return null;
    const http = guardedHttp(provider);
    return this.keep(
      provider === 'github'
        ? githubAdapter(
            http,
            credentials,
            (this.env.GITHUB_APP_SLUG ?? '').trim() || null,
          )
        : provider === 'drive'
          ? driveAdapter(http, credentials)
          : provider === 'onedrive'
            ? onedriveAdapter(http, credentials)
            : provider === 'zotero'
              ? zoteroAdapter(http, credentials)
              : dropboxAdapter(http, credentials),
    );
  }

  private keep(adapter: ProviderAdapter): ProviderAdapter {
    this.adapters.set(adapter.id, adapter);
    return adapter;
  }

  /** The key a provider's tokens are sealed under; null when none is set, and then that provider cannot be connected. */
  private key(provider: ProviderId): Buffer | null {
    const key = tokenKey(this.env.CONNECTIONS_TOKEN_KEY);
    if (key) return key;
    return provider === 'test' && testSourceExists(this.env)
      ? tokenKey(TEST_SOURCE_KEY)
      : null;
  }

  private configured(provider: ProviderId): boolean {
    return (
      providerConfigured(provider, this.env) &&
      this.key(provider) !== null &&
      this.adapter(provider) !== null
    );
  }

  private required(provider: ProviderId): {
    adapter: ProviderAdapter;
    key: Buffer;
  } {
    const adapter = this.adapter(provider);
    const key = this.key(provider);
    if (!adapter || !key) {
      // The test source in production is not a provider at all.
      if (provider === 'test') throw new NotFoundException();
      throw new ServiceUnavailableException(
        `${PROVIDERS[provider].name} is not set up on this server.`,
      );
    }
    return { adapter, key };
  }

  /** `GET /connections`: whether the plan includes connections, and each provider with the account connected to it. */
  async overview(userId: string) {
    const [allowance, rows] = await Promise.all([
      this.plans.allowance(userId),
      this.store.connectionsOf(userId),
    ]);
    const providers: ProviderView[] = offeredProviders(this.env).map((id) => {
      const row = rows.find((entry) => entry.provider === id);
      return {
        id,
        name: PROVIDERS[id].name,
        kinds: PROVIDERS[id].kinds,
        picks_at_provider: PROVIDERS[id].picksAtProvider,
        configured: this.configured(id),
        sees: PROVIDERS[id].sees,
        library: PROVIDERS[id].library,
        connected: row
          ? {
              account: row.account_label,
              connected_at: row.created_at,
              status: row.status,
              sync: PROVIDERS[id].library ? this.syncView(row) : null,
            }
          : null,
      };
    });
    return {
      entitled: allowance.entitlements.connections,
      plan: allowance.plan,
      plan_name: allowance.name,
      providers,
    };
  }

  /** How a library provider's sync stands; one still marked as running whose lease ran out stopped with a restart, and says so. */
  private syncView(row: ConnectionRow): SyncView | null {
    if (!row.sync_status) return null;
    const lost =
      row.sync_status === 'syncing' &&
      (!row.sync_claimed_at ||
        row.sync_claimed_at.getTime() < this.now().getTime() - SYNC_LEASE_MS);
    return {
      status: lost ? 'failed' : row.sync_status,
      error: lost
        ? 'The last sync stopped before it finished. Sync again.'
        : (row.sync_error ?? null),
      synced_at: row.synced_at ?? null,
      summary: row.sync_summary ?? null,
    };
  }

  /** Starts a round trip and answers with where the browser goes. `chat_id` or `project_id` asks the provider to let the person pick files on the way (Google Drive), to be added there. */
  async start(
    user: Signed,
    provider: ProviderId,
    input: {
      return_to?: string;
      chat_id?: string | null;
      project_id?: string | null;
    },
    req?: Pick<Request, 'ip' | 'headers'>,
  ) {
    await this.plans.assertEntitled(user.id, 'connections');
    const { adapter, key } = this.required(provider);
    const pick =
      PROVIDERS[provider].picksAtProvider &&
      Boolean(input.chat_id || input.project_id);
    if (pick)
      await this.canWrite(user.id, {
        chatId: input.chat_id,
        projectId: input.project_id,
      });
    const now = this.now();
    await this.store.sweepStates(now);
    const redirectUri = redirectAddress(provider, this.env);
    // OAuth 1.0a (Zotero): the provider's request token stands in for the state value, and its secret is kept where a PKCE verifier would be.
    let begun: { authorizeUrl: string; handle: string; secret: string } | null =
      null;
    if (adapter.begin) {
      try {
        begun = await adapter.begin({ redirectUri });
      } catch (error) {
        const failure = failureOf(error);
        void this.record(user, 'connection.start', provider, {
          req,
          outcome: 'failed',
          reason: failure.kind,
        });
        throw new HttpException(failure.message, HttpStatus.BAD_GATEWAY);
      }
    }
    const state = begun?.handle ?? newState();
    const { verifier, challenge } = begun
      ? { verifier: begun.secret, challenge: '' }
      : newPkce();
    await this.store.putState({
      id: stateId(state),
      user_id: user.id,
      session_id: user.session_id ?? null,
      provider,
      sealed_verifier: sealToken(verifier, key),
      return_to: safeReturnPath(input.return_to),
      chat_id: pick ? (input.chat_id ?? null) : null,
      project_id: pick && !input.chat_id ? (input.project_id ?? null) : null,
      expires_at: new Date(now.getTime() + STATE_TTL_MS),
    });
    void this.record(user, 'connection.start', provider, { req });
    return {
      authorize_url:
        begun?.authorizeUrl ??
        adapter.authorizeUrl({ state, challenge, redirectUri, pick }),
    };
  }

  /** Finishes a round trip: checks the state, trades the code for tokens, and keeps the account. Answers with the account and where to return, and what was picked on the way, for the caller to add. */
  async finish(
    user: Signed,
    provider: ProviderId,
    input: { code: string; state: string; picked?: string[] },
    req?: Pick<Request, 'ip' | 'headers'>,
  ) {
    const refuse = (why: string): never => {
      void this.record(user, 'connection.finish', provider, {
        req,
        outcome: 'refused',
        reason: why,
        risk: 'medium',
      });
      throw new BadRequestException(STATE_REFUSED);
    };
    const { adapter, key } = this.required(provider);
    if (
      !(adapter.begin
        ? REQUEST_TOKEN.test(input.state)
        : isStateValue(input.state))
    )
      refuse('malformed_state');
    const stored = await this.store.takeState(stateId(input.state));
    if (!stored) return refuse('unknown_or_used_state');
    if (stored.expires_at.getTime() <= this.now().getTime())
      return refuse('expired_state');
    if (stored.provider !== provider) return refuse('wrong_provider');
    if (stored.user_id !== user.id) return refuse('wrong_person');
    if (stored.session_id && stored.session_id !== (user.session_id ?? null))
      return refuse('wrong_session');
    const verifier = openToken(stored.sealed_verifier, key);
    if (!verifier) return refuse('unreadable_verifier');
    await this.plans.assertEntitled(user.id, 'connections');

    let tokens: TokenSet;
    let account: { id: string; label: string };
    try {
      tokens = await adapter.exchange({
        code: input.code,
        verifier,
        redirectUri: redirectAddress(provider, this.env),
        ...(adapter.begin ? { handle: input.state } : {}),
      });
      account = await adapter.account(tokens.accessToken);
    } catch (error) {
      const failure = failureOf(error);
      void this.record(user, 'connection.finish', provider, {
        req,
        outcome: 'failed',
        reason: failure.kind,
      });
      throw new HttpException(failure.message, HttpStatus.BAD_GATEWAY);
    }
    const before = await this.store.connection(user.id, provider);
    // Google sends a refresh token only with a fresh consent; an earlier one stays good for the same account.
    const sealedRefresh = tokens.refreshToken
      ? sealToken(tokens.refreshToken, key)
      : before && before.account_id === account.id
        ? before.sealed_refresh
        : null;
    if (before && before.account_id !== account.id) {
      void this.revokeQuietly(adapter, before, key);
      // What was synced from another account's library is no longer this connection's to change: it stays in the library, and the new account starts from nothing.
      if (PROVIDERS[provider].library)
        await this.store.deleteConnection(before.id);
    }
    const row = await this.store.saveConnection({
      user_id: user.id,
      provider,
      account_id: account.id,
      account_label: account.label.slice(0, 200),
      sealed_access: sealToken(tokens.accessToken, key),
      sealed_refresh: sealedRefresh,
      access_expires_at: after(this.now(), tokens.expiresIn),
      refresh_expires_at: after(this.now(), tokens.refreshExpiresIn),
      status: 'active',
      last_error: null,
    });
    await this.store.reattachSources(user.id, provider, row.id);
    void this.record(user, 'connection.connected', provider, {
      req,
      id: row.id,
      details: { account: account.label },
    });
    const picked = [...new Set(input.picked ?? [])].slice(0, 100);
    return {
      provider,
      name: PROVIDERS[provider].name,
      account: row.account_label,
      return_to: stored.return_to,
      pick:
        picked.length && (stored.chat_id || stored.project_id)
          ? {
              chat_id: stored.chat_id,
              project_id: stored.project_id,
              files: picked,
            }
          : null,
    };
  }

  /** Disconnects: ends Axya's access at the provider, then forgets the tokens. What was read stays, as copies that can no longer be refreshed. The account is forgotten here even when the provider could not be told, and the answer says which happened. */
  async disconnect(
    user: Signed,
    provider: ProviderId,
    req?: Pick<Request, 'ip' | 'headers'>,
  ) {
    const row = await this.store.connection(user.id, provider);
    if (!row)
      throw new NotFoundException(
        `${PROVIDERS[provider].name} is not connected.`,
      );
    const adapter = this.adapter(provider);
    const key = this.key(provider);
    const revoked =
      adapter && key ? await this.revokeQuietly(adapter, row, key) : false;
    const kept = await this.store.deleteConnection(row.id);
    void this.record(user, 'connection.disconnected', provider, {
      req,
      id: row.id,
      details: { account: row.account_label, revoked, links_kept: kept },
    });
    return { revoked, kept };
  }

  /** Deleting an account (users/users.service.ts): ends Axya's access at each provider the person connected, while their tokens still exist, then forgets the tokens. A provider that cannot be told is audited and the deletion goes on; the account's rows go with the account either way. Answers how many grants were ended and how many could not be. */
  async revokeAll(
    userId: string,
  ): Promise<{ revoked: number; failed: number }> {
    const rows = await this.store.connectionsOf(userId);
    let revoked = 0;
    for (const row of rows) {
      const provider = row.provider as ProviderId;
      const adapter = this.adapter(provider);
      const key = this.key(provider);
      if (adapter && key && (await this.revokeQuietly(adapter, row, key)))
        revoked += 1;
      await this.store.deleteConnection(row.id);
    }
    return { revoked, failed: rows.length - revoked };
  }

  /** Ends the grant at the provider; false when the provider could not be told (it is audited, and the caller goes on). */
  private async revokeQuietly(
    adapter: ProviderAdapter,
    row: ConnectionRow,
    key: Buffer,
  ): Promise<boolean> {
    const accessToken = openToken(row.sealed_access, key);
    const refreshToken = row.sealed_refresh
      ? openToken(row.sealed_refresh, key)
      : null;
    if (!accessToken) return false;
    try {
      await adapter.revoke({ accessToken, refreshToken });
      return true;
    } catch (error) {
      void this.record({ id: row.user_id }, 'connection.revoke', adapter.id, {
        id: row.id,
        outcome: 'failed',
        reason: failureOf(error).kind,
      });
      return false;
    }
  }

  /** The connection a person has with a provider, for choosing from it; 409 when there is none or it must be connected again. */
  async active(userId: string, provider: ProviderId): Promise<ConnectionRow> {
    const row = await this.store.connection(userId, provider);
    if (!row || row.status !== 'active')
      throw new HttpException(
        {
          statusCode: 409,
          code: row ? 'reconnect' : 'not_connected',
          message: row
            ? `${PROVIDERS[provider].name} stopped accepting Axya. Connect it again in Settings.`
            : `Connect ${PROVIDERS[provider].name} first.`,
        },
        HttpStatus.CONFLICT,
      );
    return row;
  }

  /** An access token that works now for this connection, refreshed first when it has run out. Throws a ProviderError when it cannot be had; a provider that refuses the refresh marks the connection to be connected again. */
  async accessToken(connectionId: string): Promise<string> {
    const row = await this.store.connectionById(connectionId);
    if (!row)
      throw new ProviderError(
        'refused',
        'That account is no longer connected.',
      );
    const provider = row.provider as ProviderId;
    const adapter = this.adapter(provider);
    const key = this.key(provider);
    if (!adapter || !key)
      throw new ProviderError(
        'refused',
        `${PROVIDERS[provider]?.name ?? 'That provider'} is not set up on this server.`,
      );
    const fresh =
      !row.access_expires_at ||
      row.access_expires_at.getTime() - REFRESH_MARGIN_MS >
        this.now().getTime();
    if (fresh) {
      const token = openToken(row.sealed_access, key);
      if (token) return token;
    }
    const running = this.refreshing.get(row.id);
    if (running) return running;
    const run = this.refresh(row, adapter, key).finally(() =>
      this.refreshing.delete(row.id),
    );
    this.refreshing.set(row.id, run);
    return run;
  }

  private async refresh(
    row: ConnectionRow,
    adapter: ProviderAdapter,
    key: Buffer,
  ): Promise<string> {
    const name = PROVIDERS[adapter.id].name;
    const refreshToken = row.sealed_refresh
      ? openToken(row.sealed_refresh, key)
      : null;
    const fail = async (kind: ProviderFailure, message: string) => {
      // Another copy of the server may have refreshed first, which ends the token this one held: its newer token is the answer.
      const latest = await this.store.connectionById(row.id);
      if (
        latest &&
        latest.refreshed_at &&
        latest.refreshed_at.getTime() !== (row.refreshed_at?.getTime() ?? 0)
      ) {
        const token = openToken(latest.sealed_access, key);
        if (token) return token;
      }
      if (kind === 'refused')
        await this.store.updateConnection(row.id, {
          status: 'reconnect',
          last_error: kind,
        });
      else await this.store.updateConnection(row.id, { last_error: kind });
      void this.record({ id: row.user_id }, 'connection.refresh', adapter.id, {
        id: row.id,
        outcome: 'failed',
        reason: kind,
        risk: kind === 'refused' ? 'medium' : 'low',
      });
      throw new ProviderError(
        kind,
        kind === 'refused'
          ? `${name} stopped accepting Axya. Connect it again in Settings.`
          : message,
      );
    };
    if (!refreshToken) return fail('refused', '');
    let tokens: TokenSet;
    try {
      tokens = await adapter.refresh(refreshToken);
    } catch (error) {
      const failure = failureOf(error);
      return fail(failure.kind, failure.message);
    }
    const now = this.now();
    await this.store.updateConnection(row.id, {
      sealed_access: sealToken(tokens.accessToken, key),
      // A provider that rotates refresh tokens sends the next one; one that does not keeps the one in hand.
      ...(tokens.refreshToken
        ? {
            sealed_refresh: sealToken(tokens.refreshToken, key),
            refresh_expires_at: after(now, tokens.refreshExpiresIn),
          }
        : {}),
      access_expires_at: after(now, tokens.expiresIn),
      status: 'active',
      last_error: null,
      refreshed_at: now,
    });
    return tokens.accessToken;
  }

  /** One row of the audit log. Never a token: the details are the provider, the account's label, and counts, and the log redacts by field name besides. */
  private async record(
    user: Signed,
    action: string,
    provider: ProviderId,
    extra: {
      req?: Pick<Request, 'ip' | 'headers'>;
      id?: string;
      outcome?: 'done' | 'refused' | 'failed';
      reason?: string;
      risk?: 'low' | 'medium' | 'high';
      details?: Record<string, unknown>;
    } = {},
  ): Promise<void> {
    try {
      await this.audit?.record({
        actor: { id: user.id, email: user.email ?? '' },
        action,
        target: { type: 'connection', id: extra.id ?? null, label: provider },
        details: { provider, ...extra.details },
        outcome: extra.outcome ?? 'done',
        reason: extra.reason,
        risk: extra.risk ?? 'low',
        req: extra.req ?? null,
      });
    } catch (error) {
      this.logger.warn(
        `The audit log could not be written: ${(error as Error)?.name}`,
      );
    }
  }
}

/** `seconds` after `now`, or null when there is no such time. */
function after(now: Date, seconds: number | null): Date | null {
  return seconds ? new Date(now.getTime() + seconds * 1000) : null;
}

/** A failure as its kind and a sentence of our own; anything that is not a provider's failure is told as unreachable, and its text is never passed on. */
export function failureOf(error: unknown): {
  kind: ProviderFailure;
  message: string;
} {
  if (error instanceof ProviderError)
    return { kind: error.kind, message: error.message };
  return {
    kind: 'unreachable',
    message: 'The provider could not be reached. Try again.',
  };
}
