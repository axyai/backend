import type { PaperIdentifier } from '../identifiers';
import type {
  PaperSourceId,
  SourceRecord,
  SourceSearchInput,
  SourceSearchResult,
} from '../paper.types';
import { SourceError, SourceLimiter, type SourceFetcher } from '../source-http';

/** Settings read from configuration. Every one is optional; with none set, the indexes are called without a key and without a contact address. */
export interface PapersConfig {
  /** PAPERS_CONTACT_EMAIL: sent where an index asks for a contact (Crossref's mailto, NCBI's email, the user agent). */
  contactEmail: string | null;
  /** SEMANTIC_SCHOLAR_API_KEY, sent as x-api-key. */
  semanticScholarKey: string | null;
  /** NCBI_API_KEY, sent as api_key; raises PubMed's limit from 3 to 10 requests a second. */
  ncbiKey: string | null;
  /** OPENALEX_API_KEY, sent as api_key; the keyless daily budget is shared by every caller on the server's address. */
  openAlexKey: string | null;
}

export const emptyPapersConfig: PapersConfig = {
  contactEmail: null,
  semanticScholarKey: null,
  ncbiKey: null,
  openAlexKey: null,
};

/** How long an index is left out after it answers 429. */
const COOL_DOWN_MS = 60_000;

/** One index. Subclasses build addresses and parse answers; this class owns the limiter, the deadline, the user agent, and the back-off after a 429. */
export abstract class PaperSource {
  abstract readonly id: PaperSourceId;
  /** The longest this index may take for one search or lookup, queueing included. */
  abstract readonly timeoutMs: number;
  protected abstract readonly limiter: SourceLimiter;

  constructor(
    protected readonly config: PapersConfig,
    private readonly fetcher: SourceFetcher,
  ) {}

  abstract search(input: SourceSearchInput): Promise<SourceSearchResult>;

  /** The records for one identifier; empty when this index cannot look that kind up or has no such paper. */
  abstract lookup(id: PaperIdentifier): Promise<SourceRecord[]>;

  /** `Axya/1.0`, with the contact address only when configuration gives one. */
  protected userAgent(): string {
    return this.config.contactEmail
      ? `Axya/1.0 (paper search; mailto:${this.config.contactEmail})`
      : 'Axya/1.0 (paper search)';
  }

  protected headers(): Record<string, string> {
    return { 'User-Agent': this.userAgent(), Accept: 'application/json' };
  }

  /** One GET through the limiter, within this index's deadline. A 429 starts the cool-down; a 404 is "no such paper", which only a lookup expects. */
  protected async get(
    url: string,
    deadline: number,
    headers: Record<string, string> = this.headers(),
  ): Promise<string> {
    return this.limiter.run(async () => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new SourceError('timeout', 'Deadline passed.');
      try {
        const answer = await this.fetcher(url, {
          timeoutMs: remaining,
          headers,
        });
        return answer.body;
      } catch (error) {
        if (error instanceof SourceError && error.kind === 'rate_limited') {
          this.limiter.coolDown(COOL_DOWN_MS);
        }
        throw error;
      }
    }, deadline);
  }

  protected deadline(): number {
    return Date.now() + this.timeoutMs;
  }

  /** A lookup treats "no such paper" as an empty answer, not a failure. */
  protected async getOrNothing(
    url: string,
    deadline: number,
    headers?: Record<string, string>,
  ): Promise<string | null> {
    try {
      return await this.get(url, deadline, headers);
    } catch (error) {
      if (error instanceof SourceError && error.kind === 'not_found')
        return null;
      throw error;
    }
  }
}

/** A query string from a record, leaving out empty values. */
export function queryString(
  params: Record<string, string | number | null | undefined | false>,
): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (
      value === null ||
      value === undefined ||
      value === false ||
      value === ''
    )
      continue;
    search.set(key, String(value));
  }
  return search.toString();
}
