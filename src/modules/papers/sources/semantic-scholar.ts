import type { PaperIdentifier } from '../identifiers';
import { cleanArxivId, cleanDoi, cleanPmid, familyKey } from '../identifiers';
import type {
  SourceRecord,
  SourceSearchInput,
  SourceSearchResult,
} from '../paper.types';
import { parseJson, SourceLimiter } from '../source-http';
import { cleanTitle, familyOf, plainText, yearOf } from '../text';
import { PaperSource, queryString } from './source';

export interface S2Paper {
  paperId?: string;
  title?: string | null;
  authors?: { name?: string | null }[];
  year?: number | null;
  venue?: string | null;
  journal?: { name?: string | null } | null;
  abstract?: string | null;
  externalIds?: { DOI?: string; ArXiv?: string; PubMed?: string } | null;
  citationCount?: number | null;
  isOpenAccess?: boolean | null;
  openAccessPdf?: { url?: string | null } | null;
}

interface S2List {
  total?: number;
  offset?: number;
  next?: number;
  data?: S2Paper[];
}

const BASE = 'https://api.semanticscholar.org/graph/v1';
const FIELDS =
  'paperId,title,authors,year,venue,journal,abstract,externalIds,citationCount,isOpenAccess,openAccessPdf';
/** The relevance search returns at most this many results in all. */
const MAX_DEPTH = 1_000;

export function parseS2Paper(
  paper: S2Paper,
  rank: number,
): SourceRecord | null {
  const title = cleanTitle(paper.title);
  if (!title || !paper.paperId) return null;
  const authors = (paper.authors ?? [])
    .map((author) => plainText(author.name))
    .filter((name): name is string => Boolean(name));
  const ids = paper.externalIds ?? {};
  const pdfUrl = paper.openAccessPdf?.url || null;
  return {
    source: 'semantic_scholar',
    sourceId: paper.paperId,
    rank,
    title,
    authors,
    firstFamily: familyKey(authors[0] ? familyOf(authors[0]) : null),
    year: yearOf(paper.year),
    venue: plainText(paper.journal?.name) ?? plainText(paper.venue),
    abstract: plainText(paper.abstract),
    doi: cleanDoi(ids.DOI),
    arxivId: cleanArxivId(ids.ArXiv),
    pmid: cleanPmid(ids.PubMed),
    citationCount:
      typeof paper.citationCount === 'number' ? paper.citationCount : null,
    isOpen: Boolean(paper.isOpenAccess || pdfUrl),
    pdfUrl,
    url: `https://www.semanticscholar.org/paper/${paper.paperId}`,
  };
}

export function parseS2List(body: string): SourceSearchResult {
  const data = parseJson<S2List>(body);
  const records = (data.data ?? [])
    .map((paper, index) => parseS2Paper(paper, index))
    .filter((record): record is SourceRecord => record !== null);
  return { records, total: typeof data.total === 'number' ? data.total : null };
}

/** Semantic Scholar's graph API paper search (https://api.semanticscholar.org/graph/v1/paper/search). Without a key it shares one pool with every keyless caller and is often busy; SEMANTIC_SCHOLAR_API_KEY (sent as x-api-key) gives one request a second of its own. Either way, at most one request a second goes out. */
export class SemanticScholarSource extends PaperSource {
  readonly id = 'semantic_scholar' as const;
  readonly timeoutMs = 8_000;
  protected readonly limiter = new SourceLimiter(1_100, 1);

  protected headers() {
    const headers: Record<string, string> = {
      'User-Agent': this.userAgent(),
      Accept: 'application/json',
    };
    if (this.config.semanticScholarKey)
      headers['x-api-key'] = this.config.semanticScholarKey;
    return headers;
  }

  async search(input: SourceSearchInput): Promise<SourceSearchResult> {
    const offset = (input.page - 1) * input.perPage;
    if (offset >= MAX_DEPTH) return { records: [], total: MAX_DEPTH };
    const year =
      input.yearFrom || input.yearTo
        ? `${input.yearFrom ?? ''}-${input.yearTo ?? ''}`
        : null;
    // A hyphenated word matches nothing in this index, so hyphens become spaces.
    const query = input.query.replace(/-/g, ' ');
    const params = queryString({
      query,
      offset,
      limit: Math.min(input.perPage, MAX_DEPTH - offset),
      fields: FIELDS,
      year,
    });
    // openAccessPdf is a flag without a value.
    const url = `${BASE}/paper/search?${params}${input.openAccess ? '&openAccessPdf' : ''}`;
    return parseS2List(await this.get(url, this.deadline()));
  }

  async lookup(id: PaperIdentifier): Promise<SourceRecord[]> {
    const prefix =
      id.kind === 'doi' ? 'DOI' : id.kind === 'arxiv' ? 'ARXIV' : 'PMID';
    const path = `${prefix}:${id.value.split('/').map(encodeURIComponent).join('/')}`;
    const body = await this.getOrNothing(
      `${BASE}/paper/${path}?${queryString({ fields: FIELDS })}`,
      this.deadline(),
    );
    if (!body) return [];
    const record = parseS2Paper(parseJson<S2Paper>(body), 0);
    return record ? [record] : [];
  }
}
