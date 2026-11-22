/**
 * The one shape every web search provider answers in, and the one way each calls out: a provider builds its request and parses the answer; the request itself always goes through the guarded fetch (common/access/public-https-fetch.ts), which tests replace with a recorded answer.
 */

export const WEB_PROVIDER_IDS = ['brave', 'tavily', 'exa', 'local'] as const;
export type WebProviderId = (typeof WEB_PROVIDER_IDS)[number];

/** One result, normalised: the page's title and address, the site it is on, the provider's snippet, and the date when the provider knows one (YYYY-MM-DD). */
export interface WebResult {
  title: string;
  url: string;
  site: string;
  snippet: string;
  date: string | null;
  /** Zero-based place in the provider's ranking. */
  rank: number;
}

export interface WebSearchInput {
  query: string;
  /** How many results to ask for (each provider caps it at its own most). */
  count: number;
  /** The question as the person wrote it, read only by the development source for its bracket words; never sent to a provider. */
  question?: string;
}

/** What a request to a provider gets back. */
export interface FetchedAnswer {
  status: number;
  body: string;
}

/** One request to a search API: GET with query parameters, or POST with a JSON body. Replaced in tests. */
export type SearchFetcher = (
  url: string,
  options: {
    method: 'GET' | 'POST';
    headers: Record<string, string>;
    body?: string;
    timeoutMs: number;
  },
) => Promise<FetchedAnswer>;

export type WebSearchErrorKind =
  | 'not_configured'
  | 'refused'
  | 'rate_limited'
  | 'quota'
  | 'timeout'
  | 'failed';

/** Why a search gave nothing, in a sentence the page can show. Never carries the key or the search text. */
export class WebSearchError extends Error {
  constructor(
    readonly kind: WebSearchErrorKind,
    message: string,
  ) {
    super(message);
    this.name = 'WebSearchError';
  }
}

export interface WebSearchProvider {
  id: WebProviderId;
  /** The provider's name, as the page names it ("Brave Search"). */
  name: string;
  /** Whether its terms let a result's own snippet be stored with an answer; when not, only the title, the address, and the passage Axya read from the page itself are kept. */
  storesSnippets: boolean;
  search(input: WebSearchInput, fetch: SearchFetcher): Promise<WebResult[]>;
}

/** The error for a status a search API answered with. */
export function errorForStatus(name: string, status: number): WebSearchError {
  if (status === 401 || status === 403)
    return new WebSearchError('refused', `${name} refused the server’s key.`);
  if (status === 402 || status === 432 || status === 433)
    return new WebSearchError(
      'quota',
      `${name} says the server’s search plan is used up.`,
    );
  if (status === 429)
    return new WebSearchError(
      'rate_limited',
      `${name} is limiting requests right now.`,
    );
  return new WebSearchError('failed', `${name} could not search right now.`);
}
