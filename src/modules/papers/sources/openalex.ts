import type { PaperIdentifier } from '../identifiers';
import { cleanArxivId, cleanDoi, cleanPmid, familyKey } from '../identifiers';
import type {
  SourceRecord,
  SourceSearchInput,
  SourceSearchResult,
} from '../paper.types';
import { parseJson, SourceLimiter } from '../source-http';
import { cleanTitle, familyOf, plainText, yearOf } from '../text';
import { biblioOf } from './crossref';
import { PaperSource, queryString } from './source';

interface OpenAlexLocation {
  landing_page_url?: string | null;
  pdf_url?: string | null;
  is_oa?: boolean | null;
  source?: { display_name?: string | null } | null;
}

export interface OpenAlexWork {
  id?: string;
  doi?: string | null;
  display_name?: string | null;
  title?: string | null;
  publication_year?: number | null;
  authorships?: { author?: { display_name?: string | null } | null }[];
  primary_location?: OpenAlexLocation | null;
  best_oa_location?: OpenAlexLocation | null;
  locations?: OpenAlexLocation[];
  open_access?: { is_oa?: boolean | null; oa_url?: string | null } | null;
  cited_by_count?: number | null;
  abstract_inverted_index?: Record<string, number[]> | null;
  ids?: { doi?: string; pmid?: string } | null;
  biblio?: {
    volume?: string | null;
    issue?: string | null;
    first_page?: string | null;
    last_page?: string | null;
  } | null;
}

interface OpenAlexList {
  meta?: { count?: number };
  results?: OpenAlexWork[];
}

const BASE = 'https://api.openalex.org';
const FIELDS =
  'id,doi,display_name,publication_year,authorships,primary_location,best_oa_location,locations,open_access,cited_by_count,abstract_inverted_index,ids,biblio';

/** OpenAlex keeps abstracts as word positions (for licensing reasons); this puts the words back in order. */
export function abstractFromIndex(
  index: Record<string, number[]> | null | undefined,
): string | null {
  if (!index) return null;
  const words: string[] = [];
  for (const [word, positions] of Object.entries(index)) {
    for (const position of positions) {
      if (Number.isInteger(position) && position >= 0 && position < 20_000)
        words[position] = word;
    }
  }
  return plainText(words.filter((word) => word !== undefined).join(' '));
}

function arxivFromLocations(work: OpenAlexWork): string | null {
  for (const location of [work.primary_location, ...(work.locations ?? [])]) {
    const page = location?.landing_page_url ?? '';
    const abs = /arxiv\.org\/abs\/([^?#]+)/i.exec(page);
    const id = abs ? cleanArxivId(abs[1]) : cleanArxivId(page);
    if (id) return id;
  }
  return cleanArxivId(work.doi ?? null);
}

function venueOf(work: OpenAlexWork): string | null {
  const name = work.primary_location?.source?.display_name;
  if (!name) return null;
  return /^arxiv\b/i.test(name) ? 'arXiv' : name;
}

export function parseOpenAlexWork(
  work: OpenAlexWork,
  rank: number,
): SourceRecord | null {
  const title = cleanTitle(work.display_name ?? work.title);
  if (!title || !work.id) return null;
  const authors = (work.authorships ?? [])
    .map((entry) => plainText(entry.author?.display_name))
    .filter((name): name is string => Boolean(name));
  const pdfLocation = [work.best_oa_location, ...(work.locations ?? [])].find(
    (location) => location?.is_oa && location.pdf_url,
  );
  return {
    source: 'openalex',
    sourceId: work.id.replace(/^https:\/\/openalex\.org\//, ''),
    rank,
    title,
    authors,
    firstFamily: familyKey(authors[0] ? familyOf(authors[0]) : null),
    year: yearOf(work.publication_year),
    venue: venueOf(work),
    abstract: abstractFromIndex(work.abstract_inverted_index),
    doi: cleanDoi(work.doi ?? work.ids?.doi),
    arxivId: arxivFromLocations(work),
    pmid: cleanPmid(work.ids?.pmid),
    citationCount:
      typeof work.cited_by_count === 'number' ? work.cited_by_count : null,
    isOpen: Boolean(work.open_access?.is_oa),
    pdfUrl: pdfLocation?.pdf_url ?? null,
    url: work.primary_location?.landing_page_url ?? null,
    biblio: biblioOf(
      work.biblio?.volume,
      work.biblio?.issue,
      work.biblio?.first_page
        ? work.biblio.last_page &&
          work.biblio.last_page !== work.biblio.first_page
          ? `${work.biblio.first_page}-${work.biblio.last_page}`
          : work.biblio.first_page
        : null,
    ),
  };
}

export function parseOpenAlexList(body: string): SourceSearchResult {
  const data = parseJson<OpenAlexList>(body);
  const records = (data.results ?? [])
    .map((work, index) => parseOpenAlexWork(work, index))
    .filter((record): record is SourceRecord => record !== null);
  return {
    records,
    total: typeof data.meta?.count === 'number' ? data.meta.count : null,
  };
}

/** OpenAlex works search (https://api.openalex.org/works?search=). 10 requests a second without a key, with a small free daily budget shared by everyone on the server's address; OPENALEX_API_KEY raises both. */
export class OpenAlexSource extends PaperSource {
  readonly id = 'openalex' as const;
  readonly timeoutMs = 8_000;
  protected readonly limiter = new SourceLimiter(150, 4);

  private keyParam() {
    return this.config.openAlexKey ? { api_key: this.config.openAlexKey } : {};
  }

  async search(input: SourceSearchInput): Promise<SourceSearchResult> {
    const filters = [
      input.yearFrom && `from_publication_date:${input.yearFrom}-01-01`,
      input.yearTo && `to_publication_date:${input.yearTo}-12-31`,
      input.openAccess && 'open_access.is_oa:true',
    ].filter(Boolean);
    const sort =
      input.sort === 'recent'
        ? 'publication_date:desc'
        : input.sort === 'cited'
          ? 'cited_by_count:desc'
          : null;
    const url = `${BASE}/works?${queryString({
      search: input.query,
      filter: filters.join(',') || null,
      sort,
      page: input.page,
      per_page: input.perPage,
      select: FIELDS,
      ...this.keyParam(),
    })}`;
    return parseOpenAlexList(await this.get(url, this.deadline()));
  }

  async lookup(id: PaperIdentifier): Promise<SourceRecord[]> {
    // An arXiv paper is found through arXiv's own DOI, which OpenAlex records for the preprint.
    const [prefix, value] =
      id.kind === 'pmid'
        ? ['pmid', id.value]
        : ['doi', id.kind === 'doi' ? id.value : `10.48550/arxiv.${id.value}`];
    const path = value.split('/').map(encodeURIComponent).join('/');
    const url = `${BASE}/works/${prefix}:${path}?${queryString({ select: FIELDS, ...this.keyParam() })}`;
    const body = await this.getOrNothing(url, this.deadline());
    if (!body) return [];
    const record = parseOpenAlexWork(parseJson<OpenAlexWork>(body), 0);
    return record ? [record] : [];
  }
}
