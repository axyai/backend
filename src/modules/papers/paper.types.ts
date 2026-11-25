/** The open scholarly indexes paper search asks, in the order their names are shown. Preprints (every preprint server but arXiv, through Sheaf) is asked only when Sheaf is configured. */
export const PAPER_SOURCES = [
  'openalex',
  'crossref',
  'arxiv',
  'preprints',
  'semantic_scholar',
  'pubmed',
] as const;

export type PaperSourceId = (typeof PAPER_SOURCES)[number];

export const SOURCE_NAMES: Record<PaperSourceId, string> = {
  openalex: 'OpenAlex',
  crossref: 'Crossref',
  arxiv: 'arXiv',
  preprints: 'Preprints',
  semantic_scholar: 'Semantic Scholar',
  pubmed: 'PubMed',
};

export type PaperSort = 'relevance' | 'recent' | 'cited';

/** Volume, issue, and pages ("24-66"), as a citation needs them; each null when no index said. */
export interface PaperBiblio {
  volume: string | null;
  issue: string | null;
  pages: string | null;
}

/** One paper as every route returns it, whichever indexes found it. A library row can store this shape as it is, keyed by `id`. */
export interface Paper {
  /** Stable across searches: `doi:<lowercased DOI>`, else `arxiv:<id without version>`, else `pmid:<n>`, else the first source's own id (`openalex:W…`, `s2:…`). */
  id: string;
  title: string;
  /** Display names in byline order. */
  authors: string[];
  year: number | null;
  venue: string | null;
  abstract: string | null;
  doi: string | null;
  arxiv_id: string | null;
  /** arXiv's primary category (math.AG, hep-th) when arXiv returned the paper; null otherwise. */
  arxiv_category: string | null;
  /** Volume, issue, and pages when Crossref or OpenAlex gave them; null when neither did. */
  biblio: PaperBiblio | null;
  pmid: string | null;
  /** The indexes that returned this paper, in PAPER_SOURCES order. */
  sources: PaperSourceId[];
  /** The highest count any source reported; null when none counts citations. */
  citation_count: number | null;
  open_access: {
    /** True when some source knows a free copy: arXiv, PubMed Central, or an index's open-access flag. */
    is_open: boolean;
    /** A direct PDF address when a source gave one. */
    pdf_url: string | null;
  };
  /** Where to read it: the DOI's page, else arXiv's abstract page, else PubMed's page, else the index's own page. */
  url: string | null;
}

/** What one index returned for one record, before records are merged. */
export interface SourceRecord {
  source: PaperSourceId;
  /** The index's own id, used when nothing better identifies the paper. */
  sourceId: string;
  /** Zero-based place in the index's own ranking for this request. */
  rank: number;
  title: string;
  authors: string[];
  /** The first author's family name, lowercased, for matching across indexes. */
  firstFamily: string | null;
  year: number | null;
  venue: string | null;
  abstract: string | null;
  doi: string | null;
  arxivId: string | null;
  /** arXiv's primary category; only arXiv's records carry it. */
  arxivCategory?: string | null;
  /** Where in its journal the paper is, from Crossref or OpenAlex, for a citation. */
  biblio?: PaperBiblio | null;
  pmid: string | null;
  citationCount: number | null;
  isOpen: boolean;
  pdfUrl: string | null;
  url: string | null;
}

export type SourceStatus = 'ok' | 'failed' | 'timeout' | 'rate_limited';

/** How one index answered, in words the page can show. */
export interface SourceReport {
  id: PaperSourceId;
  name: string;
  status: SourceStatus;
  /** A sentence for the person when the status is not ok; null when it is. */
  message: string | null;
  /** How many records it returned for this page. */
  returned: number;
  /** How many it says match in all, when it says. */
  total: number | null;
}

export interface SearchResponse {
  query: string;
  page: number;
  per_page: number;
  sort: PaperSort;
  results: Paper[];
  sources: SourceReport[];
  /** True when at least one index that answered has more results after this page. */
  has_more: boolean;
  /** True when this answer came from the few-minute memory cache. */
  cached: boolean;
}

export interface LookupResponse {
  /** The identifier as it was understood: `doi:…`, `arxiv:…`, or `pmid:…`. */
  identifier: string;
  paper: Paper;
  sources: SourceReport[];
}

export interface SearchFilters {
  yearFrom?: number;
  yearTo?: number;
  openAccess?: boolean;
}

export interface SourceSearchInput extends SearchFilters {
  query: string;
  page: number;
  perPage: number;
  sort: PaperSort;
}

export interface SourceSearchResult {
  records: SourceRecord[];
  total: number | null;
}
