import { SheafSource } from './sources/sheaf';
import { McpHttpClient } from '../../ai/tools/mcp-client';
import {
  BadGatewayException,
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  DEFAULT_PER_PAGE,
  type SearchPapersDto,
} from './dto/search-papers.dto';
import {
  identifierKey,
  parseIdentifier,
  type PaperIdentifier,
} from './identifiers';
import { applyFilters, mergeRecords, publicPaper, rankPapers } from './merge';
import {
  PAPER_SOURCES,
  SOURCE_NAMES,
  type LookupResponse,
  type Paper,
  type PaperSourceId,
  type SearchResponse,
  type SourceRecord,
  type SourceReport,
  type SourceSearchInput,
} from './paper.types';
import { SearchCache } from './search-cache';
import {
  publicSourceFetcher,
  SourceError,
  type SourceFetcher,
} from './source-http';
import { ArxivSource } from './sources/arxiv';
import { CrossrefSource } from './sources/crossref';
import { OpenAlexSource } from './sources/openalex';
import { PubmedSource } from './sources/pubmed';
import { SemanticScholarSource } from './sources/semantic-scholar';
import type { PaperSource, PapersConfig } from './sources/source';

export const PAPER_SOURCE_FETCHER = Symbol('PAPER_SOURCE_FETCHER');

/** How long an answer is reused: every index answered; some did not (short, so Try again soon asks the missing ones again); a lookup. */
const FULL_TTL_MS = 5 * 60_000;
const PARTIAL_TTL_MS = 30_000;
const LOOKUP_TTL_MS = 10 * 60_000;
const CACHE_ENTRIES = 300;
/** How long, and how many, papers this server returned are remembered by id, so saving a result to a library uses what the server fetched rather than what a browser sends back. */
const SERVED_TTL_MS = 2 * 60 * 60_000;
const SERVED_ENTRIES = 5_000;

type Settled<T> =
  | { id: PaperSourceId; ok: true; value: T }
  | { id: PaperSourceId; ok: false; error: SourceError };

function sentenceFor(id: PaperSourceId, error: SourceError): string {
  const name = SOURCE_NAMES[id];
  if (error.kind === 'timeout') return `${name} took too long to answer.`;
  if (error.kind === 'rate_limited')
    return `${name} is limiting requests right now.`;
  return `${name} could not be reached.`;
}

function readEmail(value: string | undefined): string | null {
  const text = value?.trim();
  return text && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text) ? text : null;
}

function readKey(value: string | undefined): string | null {
  const text = value?.trim();
  return text ? text : null;
}

/** Searches the open scholarly indexes in parallel and merges what they return; looks one paper up by DOI, arXiv id, or PubMed id. Holds nothing about the person searching, and never logs the search text. */
@Injectable()
export class PapersService {
  private readonly logger = new Logger(PapersService.name);
  /** The indexes this server can ask: Preprints only when Sheaf is configured. */
  private readonly sources: Partial<Record<PaperSourceId, PaperSource>>;
  private readonly available: PaperSourceId[];
  private readonly searches = new SearchCache<SearchResponse>(CACHE_ENTRIES);
  private readonly lookups = new SearchCache<LookupResponse>(CACHE_ENTRIES);
  private readonly running = new Map<string, Promise<SearchResponse>>();
  private readonly served = new SearchCache<Paper>(SERVED_ENTRIES);

  constructor(
    configService: ConfigService,
    @Optional() @Inject(PAPER_SOURCE_FETCHER) fetcher?: SourceFetcher,
  ) {
    const config: PapersConfig = {
      contactEmail: readEmail(
        configService.get<string>('PAPERS_CONTACT_EMAIL'),
      ),
      semanticScholarKey: readKey(
        configService.get<string>('SEMANTIC_SCHOLAR_API_KEY'),
      ),
      ncbiKey: readKey(configService.get<string>('NCBI_API_KEY')),
      openAlexKey: readKey(configService.get<string>('OPENALEX_API_KEY')),
    };
    const fetch = fetcher ?? publicSourceFetcher;
    const sheafUrl = configService.get<string>('SHEAF_MCP_URL')?.trim();
    const sheaf = sheafUrl
      ? new McpHttpClient(
          sheafUrl,
          configService.get<string>('SHEAF_MCP_TOKEN')?.trim() || null,
        )
      : null;
    this.sources = {
      openalex: new OpenAlexSource(config, fetch),
      crossref: new CrossrefSource(config, fetch),
      // arXiv through Sheaf's own copy, searched by meaning as well as words, when it is configured (sources/sheaf.ts); arXiv's API otherwise.
      arxiv: sheaf
        ? new SheafSource(config, fetch, sheaf, 'arxiv')
        : new ArxivSource(config, fetch),
      // Every other preprint server Sheaf holds (bioRxiv, SSRN, the OSF servers, HAL, Zenodo, …).
      ...(sheaf
        ? { preprints: new SheafSource(config, fetch, sheaf, 'preprints') }
        : {}),
      semantic_scholar: new SemanticScholarSource(config, fetch),
      pubmed: new PubmedSource(config, fetch),
    };
    this.available = PAPER_SOURCES.filter((id) => this.sources[id]);
  }

  async search(dto: SearchPapersDto): Promise<SearchResponse> {
    const chosen = this.available.filter(
      (id) => !dto.source?.length || dto.source.includes(id),
    );
    const input: SourceSearchInput = {
      query: dto.q.replace(/\s+/g, ' ').trim(),
      page: dto.page ?? 1,
      perPage: dto.per_page ?? DEFAULT_PER_PAGE,
      sort: dto.sort ?? 'relevance',
      yearFrom: dto.year_from,
      yearTo: dto.year_to,
      openAccess: dto.open_access === true,
    };
    const key = JSON.stringify([
      input.query.toLowerCase(),
      input.page,
      input.perPage,
      input.sort,
      input.yearFrom ?? null,
      input.yearTo ?? null,
      input.openAccess,
      chosen,
    ]);

    const cached = this.searches.get(key);
    if (cached) return { ...cached, cached: true };
    // Two people running the same search at once share one round of requests.
    const pending = this.running.get(key);
    if (pending) return pending;

    const work = this.runSearch(input, chosen).then((response) => {
      for (const paper of response.results)
        this.served.set(paper.id, paper, SERVED_TTL_MS);
      const answered = response.sources.filter(
        (source) => source.status === 'ok',
      ).length;
      if (answered === response.sources.length)
        this.searches.set(key, response, FULL_TTL_MS);
      else if (answered > 0) this.searches.set(key, response, PARTIAL_TTL_MS);
      return response;
    });
    this.running.set(key, work);
    try {
      return await work;
    } finally {
      this.running.delete(key);
    }
  }

  private async runSearch(
    input: SourceSearchInput,
    chosen: PaperSourceId[],
  ): Promise<SearchResponse> {
    const settled = await Promise.all(
      chosen.map((id) =>
        this.settle(id, () => this.sources[id]!.search(input)),
      ),
    );
    const records: SourceRecord[] = [];
    const reports: SourceReport[] = [];
    let hasMore = false;
    for (const answer of settled) {
      if (answer.ok) {
        records.push(...answer.value.records);
        const { total } = answer.value;
        const returned = answer.value.records.length;
        if (
          total !== null
            ? total > input.page * input.perPage
            : returned >= input.perPage
        )
          hasMore = true;
        reports.push({
          id: answer.id,
          name: SOURCE_NAMES[answer.id],
          status: 'ok',
          message: null,
          returned,
          total,
        });
      } else {
        reports.push({
          id: answer.id,
          name: SOURCE_NAMES[answer.id],
          status:
            answer.error.kind === 'timeout'
              ? 'timeout'
              : answer.error.kind === 'rate_limited'
                ? 'rate_limited'
                : 'failed',
          message: sentenceFor(answer.id, answer.error),
          returned: 0,
          total: null,
        });
      }
    }
    const papers = rankPapers(
      applyFilters(mergeRecords(records), input),
      input.sort,
    );
    return {
      query: input.query,
      page: input.page,
      per_page: input.perPage,
      sort: input.sort,
      results: papers.map(publicPaper),
      sources: reports,
      has_more: hasMore,
      cached: false,
    };
  }

  async lookup(text: string): Promise<LookupResponse> {
    const identifier = parseIdentifier(text);
    if (!identifier) {
      throw new BadRequestException(
        'That is not a DOI, an arXiv id, or a PubMed id. Use one such as 10.1007/BF01475864, 2401.01234, or PMID 31452104.',
      );
    }
    const key = identifierKey(identifier);
    const cached = this.lookups.get(key);
    if (cached) return cached;

    const settled = await Promise.all(
      this.available.map((id) =>
        this.settle(id, () => this.sources[id]!.lookup(identifier)),
      ),
    );
    const records = settled.flatMap((answer) =>
      answer.ok ? answer.value : [],
    );
    const reports: SourceReport[] = settled.map((answer) =>
      answer.ok
        ? {
            id: answer.id,
            name: SOURCE_NAMES[answer.id],
            status: 'ok',
            message: null,
            returned: answer.value.length,
            total: null,
          }
        : {
            id: answer.id,
            name: SOURCE_NAMES[answer.id],
            status:
              answer.error.kind === 'timeout'
                ? 'timeout'
                : answer.error.kind === 'rate_limited'
                  ? 'rate_limited'
                  : 'failed',
            message: sentenceFor(answer.id, answer.error),
            returned: 0,
            total: null,
          },
    );
    const match = mergeRecords(records).find((paper) =>
      matches(paper, identifier),
    );
    if (!match) {
      if (settled.every((answer) => !answer.ok)) {
        throw new BadGatewayException(
          'None of the paper indexes answered. Try again in a minute.',
        );
      }
      throw new NotFoundException(
        `No paper was found for ${describe(identifier)}. Check it and try again.`,
      );
    }
    const response: LookupResponse = {
      identifier: key,
      paper: publicPaper(match),
      sources: reports,
    };
    if (settled.some((answer) => answer.ok))
      this.lookups.set(key, response, LOOKUP_TTL_MS);
    this.served.set(response.paper.id, response.paper, SERVED_TTL_MS);
    return response;
  }

  /** A paper this server returned from a search or a lookup in the last two hours, by its id; null when it has not, or has forgotten. */
  servedPaper(id: string): Paper | null {
    return this.served.get(id) ?? null;
  }

  /** Runs one index's request, turning any failure into a report instead of letting it fail the search. The race is a second guard behind the index's own deadline. */
  private async settle<T>(
    id: PaperSourceId,
    task: () => Promise<T>,
  ): Promise<Settled<T>> {
    const limit = this.sources[id]!.timeoutMs + 1_000;
    let timer: NodeJS.Timeout | undefined;
    try {
      const value = await Promise.race([
        task(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new SourceError('timeout', 'No answer in time.')),
            limit,
          );
        }),
      ]);
      return { id, ok: true, value };
    } catch (error) {
      const failure =
        error instanceof SourceError
          ? error
          : new SourceError(
              'failed',
              error instanceof Error ? error.message : 'unknown error',
            );
      // The index and what went wrong, never the search text or who searched.
      this.logger.warn(
        `${SOURCE_NAMES[id]} left out (${failure.kind}): ${failure.message}`,
      );
      return { id, ok: false, error: failure };
    } finally {
      clearTimeout(timer);
    }
  }
}

function matches(
  paper: { doi: string | null; arxiv_id: string | null; pmid: string | null },
  id: PaperIdentifier,
): boolean {
  if (id.kind === 'doi') return paper.doi?.toLowerCase() === id.value;
  if (id.kind === 'arxiv') return paper.arxiv_id === id.value;
  return paper.pmid === id.value;
}

function describe(id: PaperIdentifier): string {
  if (id.kind === 'doi') return `the DOI ${id.value}`;
  if (id.kind === 'arxiv') return `the arXiv id ${id.value}`;
  return `the PubMed id ${id.value}`;
}
