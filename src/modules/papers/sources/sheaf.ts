import type { PaperIdentifier } from '../identifiers';
import { cleanArxivId } from '../identifiers';
import type {
  SourceRecord,
  SourceSearchInput,
  SourceSearchResult,
} from '../paper.types';
import { SourceError, SourceLimiter, type SourceFetcher } from '../source-http';
import { cleanTitle, familyOf, plainText, texAccents, yearOf } from '../text';
import { McpHttpClient } from '../../../ai/tools/mcp-client';
import { PaperSource, type PapersConfig } from './source';

/**
 * Preprints through Sheaf (Axya/sheaf), asked over MCP with the same token the chat's tools use, searched by keyword and by meaning together. One client serves two of paper search's indexes: `arxiv`, Sheaf's copy of every arXiv record, in place of arXiv's own API when SHEAF_MCP_URL is set (no three-second wait between requests, and search by what papers are about); and `preprints`, every other server Sheaf holds (bioRxiv, medRxiv, SSRN, Research Square, the OSF servers, ChemRxiv, HAL, Zenodo, and the rest), each record naming its server as its venue and keyed by its DOI where it has one, so it merges with the same paper from Crossref or OpenAlex. A record carries its whole abstract (grounding reads it as the passage) and its link; a lookup reads the full record.
 */

/** The most a page may ask of Sheaf's search (its own ceiling). */
const MOST = 50;
/** Abstracts whole, as the arXiv API gives them, for grounding and research to read. */
const ABSTRACT = 4_000;

type Hit = {
  id: string;
  server: string;
  server_name?: string;
  title: string;
  authors: string[];
  date: string | null;
  categories?: string[];
  abstract: string;
  url?: string;
  doi?: string | null;
  published_doi?: string | null;
  score?: number | null;
};

type Record_ = Omit<Hit, 'authors'> & {
  authors: Array<{ name: string } | string>;
  journal_ref?: string | null;
  found?: boolean;
};

export type SheafIndex = 'arxiv' | 'preprints';

export class SheafSource extends PaperSource {
  readonly timeoutMs = 12_000;
  protected readonly limiter = new SourceLimiter(0, 6);

  constructor(
    config: PapersConfig,
    fetcher: SourceFetcher,
    private readonly client: McpHttpClient,
    readonly id: SheafIndex = 'arxiv',
  ) {
    super(config, fetcher);
  }

  async search(input: SourceSearchInput): Promise<SourceSearchResult> {
    if (!input.query.trim()) return { records: [], total: 0 };
    // Sheaf has no offset: a later page asks for everything up to it and keeps its own slice, within Sheaf's ceiling.
    const end = Math.min(MOST, input.page * input.perPage);
    const start = (input.page - 1) * input.perPage;
    if (start >= end) return { records: [], total: null };
    const answer = (await this.call('search_papers', {
      query: input.query.slice(0, 500),
      mode: 'hybrid',
      limit: end,
      sort: input.sort === 'recent' ? 'newest' : 'relevance',
      abstract_length: ABSTRACT,
      ...(this.id === 'arxiv'
        ? { servers: ['arxiv'] }
        : { exclude_servers: ['arxiv'] }),
      ...(input.yearFrom ? { date_from: `${input.yearFrom}-01-01` } : {}),
      ...(input.yearTo ? { date_until: `${input.yearTo}-12-31` } : {}),
    })) as { hits?: Hit[] };
    const hits = (answer.hits ?? []).slice(start, end);
    return {
      records: hits.map((hit, index) => this.record(hit, start + index)),
      total: null,
    };
  }

  async lookup(id: PaperIdentifier): Promise<SourceRecord[]> {
    // arXiv's index looks up arXiv ids; the other servers' by DOI (arXiv's own DOIs excepted, which name arXiv papers).
    if (
      this.id === 'arxiv'
        ? id.kind !== 'arxiv'
        : id.kind !== 'doi' || id.value.startsWith('10.48550/')
    )
      return [];
    const paper = (await this.call('get_paper', { id: id.value })) as Record_;
    if (!paper || paper.found === false) return [];
    if ((paper.server === 'arxiv') !== (this.id === 'arxiv')) return [];
    return [
      this.record(
        {
          ...paper,
          authors: paper.authors.map((author) =>
            typeof author === 'string' ? author : author.name,
          ),
        },
        0,
        paper.journal_ref ?? null,
      ),
    ];
  }

  private record(
    hit: Hit,
    rank: number,
    journal: string | null = null,
  ): SourceRecord {
    const authors = hit.authors.map((name) => texAccents(name)).filter(Boolean);
    const common = {
      rank,
      title: cleanTitle(texAccents(hit.title)) ?? hit.title,
      authors,
      firstFamily: authors[0]
        ? (familyOf(authors[0])?.toLowerCase() ?? null)
        : null,
      year: yearOf(hit.date?.slice(0, 4) ?? null),
      abstract: plainText(texAccents(hit.abstract)) || null,
      pmid: null,
      citationCount: null,
      isOpen: true,
    };
    if (this.id === 'arxiv') {
      const arxivId = cleanArxivId(hit.id) ?? hit.id;
      return {
        ...common,
        source: 'arxiv',
        sourceId: arxivId,
        venue: journal,
        // An arXiv paper's own DOI is the published version's, as its authors gave it.
        doi: hit.published_doi ?? null,
        arxivId,
        arxivCategory: hit.categories?.[0] ?? null,
        pdfUrl: `https://arxiv.org/pdf/${arxivId}`,
        url: `https://arxiv.org/abs/${arxivId}`,
      };
    }
    return {
      ...common,
      source: 'preprints',
      sourceId: hit.id,
      // The server the preprint is on, as a journal's name would be.
      venue: hit.server_name ?? hit.server,
      doi: hit.doi ?? (hit.id.startsWith('10.') ? hit.id : null),
      arxivId: null,
      pdfUrl: null,
      url: hit.url ?? null,
    };
  }

  /** One tool call; a failure is the index failing, as an HTTP error is for the others. */
  private async call(
    name: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    let result: Awaited<ReturnType<McpHttpClient['callTool']>>;
    const deadline = AbortSignal.timeout(this.timeoutMs);
    try {
      result = await this.client.callTool(name, args, deadline);
    } catch {
      // The detail is for the server's log and never holds the search text.
      throw deadline.aborted
        ? new SourceError('timeout', `Sheaf's ${name} did not answer in time.`)
        : new SourceError('failed', `Sheaf's ${name} could not be reached.`);
    }
    if (result.isError)
      throw new SourceError('failed', `Sheaf's ${name} refused the request.`);
    return result.structured ?? JSON.parse(result.text || '{}');
  }
}
