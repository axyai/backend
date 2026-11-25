import type { PaperIdentifier } from '../identifiers';
import { cleanDoi, familyKey } from '../identifiers';
import type {
  SourceRecord,
  SourceSearchInput,
  SourceSearchResult,
} from '../paper.types';
import { parseJson, SourceLimiter } from '../source-http';
import { cleanTitle, familyOf, plainText, yearOf } from '../text';
import { PaperSource, queryString, type PapersConfig } from './source';
import type { SourceFetcher } from '../source-http';

interface CrossrefAuthor {
  given?: string;
  family?: string;
  name?: string;
}

export interface CrossrefWork {
  DOI?: string;
  URL?: string;
  type?: string;
  title?: string[];
  author?: CrossrefAuthor[];
  issued?: { 'date-parts'?: (number | null)[][] };
  published?: { 'date-parts'?: (number | null)[][] };
  'container-title'?: string[];
  abstract?: string;
  'is-referenced-by-count'?: number;
  license?: { URL?: string }[];
  volume?: string;
  issue?: string;
  page?: string;
}

interface CrossrefList {
  message?: { 'total-results'?: number; items?: CrossrefWork[] };
}

const BASE = 'https://api.crossref.org';
const FIELDS =
  'DOI,URL,type,title,author,issued,published,container-title,abstract,is-referenced-by-count,license,volume,issue,page';
/** Record kinds that are parts or reviews of a paper rather than a paper. */
const NOT_PAPERS = new Set(['component', 'peer-review', 'grant']);

/** Volume, issue, and pages, or null when Crossref gave none of them. */
export function biblioOf(
  volume: string | null | undefined,
  issue: string | null | undefined,
  pages: string | null | undefined,
) {
  const clean = (value: string | null | undefined) =>
    typeof value === 'string' && value.trim() ? value.trim() : null;
  const biblio = {
    volume: clean(volume),
    issue: clean(issue),
    pages: clean(pages),
  };
  return biblio.volume || biblio.issue || biblio.pages ? biblio : null;
}

function nameOf(author: CrossrefAuthor): string | null {
  if (author.given && author.family)
    return plainText(`${author.given} ${author.family}`);
  return plainText(author.family ?? author.name ?? null);
}

export function parseCrossrefWork(
  work: CrossrefWork,
  rank: number,
): SourceRecord | null {
  const doi = cleanDoi(work.DOI);
  const title = cleanTitle(work.title?.[0]);
  if (!doi || !title || NOT_PAPERS.has(work.type ?? '')) return null;
  const people = work.author ?? [];
  const authors = people
    .map(nameOf)
    .filter((name): name is string => Boolean(name));
  const first = people[0];
  const year = yearOf(
    work.issued?.['date-parts']?.[0]?.[0] ??
      work.published?.['date-parts']?.[0]?.[0],
  );
  return {
    source: 'crossref',
    sourceId: doi,
    rank,
    title,
    authors,
    firstFamily: familyKey(
      first
        ? (first.family ?? (first.name ? familyOf(first.name) : null))
        : null,
    ),
    year,
    venue: plainText(work['container-title']?.[0]),
    abstract: plainText(work.abstract),
    doi,
    arxivId: null,
    pmid: null,
    citationCount:
      typeof work['is-referenced-by-count'] === 'number'
        ? work['is-referenced-by-count']
        : null,
    // A Creative Commons licence is the one open-access signal Crossref gives; its full-text links are often for text mining only, so none is offered as the PDF.
    isOpen: (work.license ?? []).some((licence) =>
      /creativecommons\.org/i.test(licence.URL ?? ''),
    ),
    pdfUrl: null,
    url: `https://doi.org/${doi}`,
    biblio: biblioOf(work.volume, work.issue, work.page),
  };
}

export function parseCrossrefList(body: string): SourceSearchResult {
  const data = parseJson<CrossrefList>(body);
  const records = (data.message?.items ?? [])
    .map((work, index) => parseCrossrefWork(work, index))
    .filter((record): record is SourceRecord => record !== null);
  const total = data.message?.['total-results'];
  return { records, total: typeof total === 'number' ? total : null };
}

/** Crossref works (https://api.crossref.org/works?query=). The public pool allows one list request a second, one at a time; with PAPERS_CONTACT_EMAIL sent as mailto, the polite pool allows three a second, three at a time. */
export class CrossrefSource extends PaperSource {
  readonly id = 'crossref' as const;
  readonly timeoutMs = 9_000;
  protected readonly limiter: SourceLimiter;

  constructor(config: PapersConfig, fetcher: SourceFetcher) {
    super(config, fetcher);
    this.limiter = config.contactEmail
      ? new SourceLimiter(350, 3)
      : new SourceLimiter(1_000, 1);
  }

  async search(input: SourceSearchInput): Promise<SourceSearchResult> {
    const filters = [
      input.yearFrom && `from-pub-date:${input.yearFrom}`,
      input.yearTo && `until-pub-date:${input.yearTo}`,
    ].filter(Boolean);
    const sort =
      input.sort === 'recent'
        ? 'published'
        : input.sort === 'cited'
          ? 'is-referenced-by-count'
          : null;
    const url = `${BASE}/works?${queryString({
      query: input.query,
      filter: filters.join(',') || null,
      sort,
      order: sort ? 'desc' : null,
      rows: input.perPage,
      offset: (input.page - 1) * input.perPage,
      select: FIELDS,
      mailto: this.config.contactEmail,
    })}`;
    return parseCrossrefList(await this.get(url, this.deadline()));
  }

  async lookup(id: PaperIdentifier): Promise<SourceRecord[]> {
    if (id.kind !== 'doi') return [];
    const path = id.value.split('/').map(encodeURIComponent).join('/');
    const url = `${BASE}/works/${path}${this.config.contactEmail ? `?${queryString({ mailto: this.config.contactEmail })}` : ''}`;
    const body = await this.getOrNothing(url, this.deadline());
    if (!body) return [];
    const work = parseJson<{ message?: CrossrefWork }>(body).message;
    const record = work ? parseCrossrefWork(work, 0) : null;
    return record ? [record] : [];
  }
}
