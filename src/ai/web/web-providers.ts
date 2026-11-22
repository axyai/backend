/**
 * The web search APIs Axya can use, behind one interface (web-search.types.ts), chosen by WEB_SEARCH_PROVIDER with WEB_SEARCH_API_KEY.
 *
 *   brave   Brave Search API, GET https://api.search.brave.com/res/v1/web/search, key in X-Subscription-Token; an independent index; at most 20 results a request. Its terms let results be stored only on a plan with storage rights, so a stored answer keeps a result's title and address and the passage Axya read from the page itself, never Brave's snippet.
 *   tavily  Tavily Search, POST https://api.tavily.com/search, bearer key; built for assistants, returns a passage per result; at most 20 results; search_depth basic (1 credit).
 *   exa     Exa Search, POST https://api.exa.ai/search, x-api-key; neural search with highlights; type auto.
 *
 * Each parser reads only the fields it needs and drops a result without an https address or a title.
 */
import { dayOf } from './html-text';
import { siteOf } from './passages';
import {
  WebSearchError,
  errorForStatus,
  type SearchFetcher,
  type WebResult,
  type WebSearchInput,
  type WebSearchProvider,
} from './web-search.types';

const TIMEOUT_MS = 10_000;

const text = (value: unknown, max: number) =>
  typeof value === 'string'
    ? value.replace(/\s+/g, ' ').trim().slice(0, max)
    : '';

/** Strips the bold markup some providers put around the words that matched. */
const plain = (value: string) => value.replace(/<\/?(strong|b|em)>/gi, '');

function normalise(
  raw: { title: unknown; url: unknown; snippet: unknown; date: unknown },
  rank: number,
): WebResult | null {
  const url = text(raw.url, 2_000);
  const title = plain(text(raw.title, 300));
  if (!/^https:\/\//i.test(url) || !title) return null;
  return {
    title,
    url,
    site: siteOf(url),
    snippet: plain(text(raw.snippet, 600)),
    date: dayOf(typeof raw.date === 'string' ? raw.date : null),
    rank,
  };
}

function parse(body: string, name: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(body);
    if (value && typeof value === 'object')
      return value as Record<string, unknown>;
  } catch {
    // Fall through to the error below.
  }
  throw new WebSearchError(
    'failed',
    `${name} sent an answer that could not be read.`,
  );
}

async function call(
  fetch: SearchFetcher,
  name: string,
  url: string,
  options: Parameters<SearchFetcher>[1],
) {
  const answer = await fetch(url, options);
  if (answer.status < 200 || answer.status >= 300)
    throw errorForStatus(name, answer.status);
  return parse(answer.body, name);
}

const list = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value)
    ? value.filter(
        (entry): entry is Record<string, unknown> =>
          !!entry && typeof entry === 'object',
      )
    : [];

function results(entries: (WebResult | null)[]): WebResult[] {
  const seen = new Set<string>();
  const out: WebResult[] = [];
  for (const entry of entries) {
    if (!entry || seen.has(entry.url)) continue;
    seen.add(entry.url);
    out.push({ ...entry, rank: out.length });
  }
  return out;
}

export function braveProvider(key: string): WebSearchProvider {
  const name = 'Brave Search';
  return {
    id: 'brave',
    name,
    storesSnippets: false,
    async search(input: WebSearchInput, fetch: SearchFetcher) {
      const params = new URLSearchParams({
        q: input.query,
        count: String(Math.min(Math.max(1, input.count), 20)),
        safesearch: 'moderate',
        extra_snippets: 'false',
      });
      const body = await call(
        fetch,
        name,
        `https://api.search.brave.com/res/v1/web/search?${params}`,
        {
          method: 'GET',
          headers: { Accept: 'application/json', 'X-Subscription-Token': key },
          timeoutMs: TIMEOUT_MS,
        },
      );
      const web = (body.web ?? {}) as Record<string, unknown>;
      return results(
        list(web.results).map((entry, rank) =>
          normalise(
            {
              title: entry.title,
              url: entry.url,
              snippet: entry.description,
              date: entry.page_age ?? entry.age,
            },
            rank,
          ),
        ),
      );
    },
  };
}

export function tavilyProvider(key: string): WebSearchProvider {
  const name = 'Tavily';
  return {
    id: 'tavily',
    name,
    storesSnippets: true,
    async search(input: WebSearchInput, fetch: SearchFetcher) {
      const body = await call(fetch, name, 'https://api.tavily.com/search', {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Authorization: `Bearer ${key}`,
        },
        body: JSON.stringify({
          query: input.query,
          search_depth: 'basic',
          max_results: Math.min(Math.max(1, input.count), 20),
          include_answer: false,
          include_raw_content: false,
          include_published_date: true,
        }),
        timeoutMs: TIMEOUT_MS,
      });
      return results(
        list(body.results).map((entry, rank) =>
          normalise(
            {
              title: entry.title,
              url: entry.url,
              snippet: entry.content,
              date: entry.published_date,
            },
            rank,
          ),
        ),
      );
    },
  };
}

export function exaProvider(key: string): WebSearchProvider {
  const name = 'Exa';
  return {
    id: 'exa',
    name,
    storesSnippets: true,
    async search(input: WebSearchInput, fetch: SearchFetcher) {
      const body = await call(fetch, name, 'https://api.exa.ai/search', {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'x-api-key': key,
        },
        body: JSON.stringify({
          query: input.query,
          type: 'auto',
          numResults: Math.min(Math.max(1, input.count), 25),
          contents: { highlights: { maxCharacters: 600 } },
        }),
        timeoutMs: TIMEOUT_MS,
      });
      return results(
        list(body.results).map((entry, rank) =>
          normalise(
            {
              title: entry.title,
              url: entry.url,
              snippet: Array.isArray(entry.highlights)
                ? entry.highlights
                    .filter((h) => typeof h === 'string')
                    .join(' … ')
                : entry.text,
              date: entry.publishedDate,
            },
            rank,
          ),
        ),
      );
    },
  };
}
