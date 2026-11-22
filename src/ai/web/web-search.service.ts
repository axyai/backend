/**
 * Web search for the assistant: the provider WEB_SEARCH_PROVIDER names (brave, tavily, or exa) with WEB_SEARCH_API_KEY, or, outside production when none is configured, the development source (web-local.ts). Production never uses the development source; with nothing configured there, web search is simply unavailable and the page says so. Answers are kept for five minutes, so the same search from two questions costs one request; requests to the provider are spaced at least a fifth of a second apart on this server. Every request goes through the guarded fetch. Nothing about the person searching is sent, and the search text is never logged.
 */
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  fetchPublicHttps,
  PublicFetchError,
} from '../../common/access/public-https-fetch';
import { braveProvider, exaProvider, tavilyProvider } from './web-providers';
import { localProvider } from './web-local';
import { TtlCache } from './ttl-cache';
import {
  WebSearchError,
  type SearchFetcher,
  type WebProviderId,
  type WebResult,
  type WebSearchProvider,
} from './web-search.types';

const CACHE_TTL_MS = 5 * 60_000;
const SPACING_MS = 200;
const MAX_ANSWER_BYTES = 2 * 1024 * 1024;

/** The default way a provider is called: the guarded fetch, its refusals turned into a status the provider's parser maps to a sentence. */
export const guardedSearchFetcher: SearchFetcher = async (url, options) => {
  try {
    const answer = await fetchPublicHttps(url, {
      maxBytes: MAX_ANSWER_BYTES,
      timeoutMs: options.timeoutMs,
      maxRedirects: 0,
      headers: options.headers,
      method: options.method,
      body: options.body,
    });
    return { status: 200, body: answer.buffer.toString('utf8') };
  } catch (error) {
    if (error instanceof PublicFetchError && error.status)
      return { status: error.status, body: '' };
    if (error instanceof PublicFetchError && /too long/i.test(error.message))
      throw new WebSearchError('timeout', 'The web search took too long.');
    throw new WebSearchError(
      'failed',
      'The web search service could not be reached.',
    );
  }
};

export interface WebAvailability {
  available: boolean;
  provider: WebProviderId | null;
  name: string | null;
  /** True for the development source, so the page can say the results are scripted. */
  development: boolean;
  message: string | null;
}

@Injectable()
export class WebSearchService {
  private readonly logger = new Logger(WebSearchService.name);
  private readonly cache = new TtlCache<WebResult[]>(300);
  private lastCall = 0;
  private queue: Promise<void> = Promise.resolve();
  /** How a provider is called; replaced in tests so no request leaves. */
  fetcher: SearchFetcher = guardedSearchFetcher;
  /** The provider in use, read once from the settings; replaced in tests. */
  provider: WebSearchProvider | null;
  private readonly reason: string | null;

  constructor(private readonly config: ConfigService) {
    const chosen = this.pick();
    this.provider = chosen.provider;
    this.reason = chosen.reason;
  }

  private get production(): boolean {
    return this.config.get<string>('NODE_ENV') === 'production';
  }

  private pick(): {
    provider: WebSearchProvider | null;
    reason: string | null;
  } {
    const name = (this.config.get<string>('WEB_SEARCH_PROVIDER') ?? '')
      .trim()
      .toLowerCase();
    const key = (this.config.get<string>('WEB_SEARCH_API_KEY') ?? '').trim();
    const development =
      !this.production && (name === '' || name === 'local' || !key);
    if (name && name !== 'local' && key) {
      if (name === 'brave')
        return { provider: braveProvider(key), reason: null };
      if (name === 'tavily')
        return { provider: tavilyProvider(key), reason: null };
      if (name === 'exa') return { provider: exaProvider(key), reason: null };
      this.logger.warn(
        `WEB_SEARCH_PROVIDER names a provider Axya does not know; web search is off.`,
      );
      return {
        provider: development ? localProvider() : null,
        reason: 'Web search is not set up on this server.',
      };
    }
    if (development) return { provider: localProvider(), reason: null };
    return {
      provider: null,
      reason: 'Web search is not set up on this server.',
    };
  }

  /** Whether the web can be searched, with which provider, and why not. */
  availability(): WebAvailability {
    const provider = this.provider;
    return {
      available: provider !== null,
      provider: provider?.id ?? null,
      name: provider?.name ?? null,
      development: provider?.id === 'local',
      message: provider ? null : this.reason,
    };
  }

  /** True when the development source answers, so the page reader serves its pages from memory. */
  get development(): boolean {
    return this.provider?.id === 'local';
  }

  /** Searches the web. Throws a WebSearchError with a sentence for the person when it cannot. */
  async search(
    query: string,
    options: { count?: number; question?: string } = {},
  ): Promise<WebResult[]> {
    const provider = this.provider;
    if (!provider)
      throw new WebSearchError(
        'not_configured',
        this.reason ?? 'Web search is not set up on this server.',
      );
    const count = Math.min(Math.max(options.count ?? 5, 1), 10);
    const scripted =
      provider.id === 'local'
        ? ((options.question ?? '').match(/\[[a-z-]+\]/gi)?.join('') ?? '')
        : '';
    const key = JSON.stringify([
      provider.id,
      query.toLowerCase(),
      count,
      scripted,
    ]);
    const cached = this.cache.get(key);
    if (cached) return cached;
    await this.spaced();
    const results = await provider.search(
      {
        query,
        count,
        question: provider.id === 'local' ? options.question : undefined,
      },
      this.fetcher,
    );
    this.cache.set(key, results, CACHE_TTL_MS);
    return results;
  }

  /** Waits until at least SPACING_MS have passed since the last request to the provider. */
  private spaced(): Promise<void> {
    const turn = this.queue.then(async () => {
      const wait = this.lastCall + SPACING_MS - Date.now();
      if (wait > 0) await new Promise((done) => setTimeout(done, wait));
      this.lastCall = Date.now();
    });
    this.queue = turn.catch(() => undefined);
    return turn;
  }

  clearCache() {
    this.cache.clear();
  }
}
