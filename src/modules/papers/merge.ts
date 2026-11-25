import { titleKey } from './identifiers';
import {
  PAPER_SOURCES,
  type Paper,
  type PaperSort,
  type PaperSourceId,
  type SearchFilters,
  type SourceRecord,
} from './paper.types';
import { isShouting, unshout } from './text';

/**
 * How one paper's records from several indexes become one result, and how results are ordered.
 *
 * Matching: two records are the same paper when they share a DOI (compared lowercased), or an arXiv id (compared without its version), or, failing both, the same title (accents, case, markup, and punctuation ignored) with the same first author's family name and the same year. Matching is transitive: an OpenAlex record holding both a DOI and an arXiv id joins Crossref's record (by the DOI) and arXiv's (by the id) into one.
 *
 * Fields: each field is taken from the index that is best at it (see the priority lists below), passing over titles in capitals throughout or with characters lost to a wrong encoding when another index spells it properly; the author list is the longest one given; the abstract is arXiv's when it has one (the authors' text with its TeX), otherwise the longest; the citation count is the highest any index reports; a paper is open access when any index says so.
 *
 * Ranking: every result scores the sum, over the indexes that returned it, of 1 / (10 + its place in that index's own ranking), counting from 0. A paper several indexes agree on outranks one that only one index ranked a little higher. Sorted by relevance, ties go to more citations, then the newer year. Sorted by recent, the year decides first (unknown years last), then the score. Sorted by cited, the citation count decides first (unknown counts last), then the score.
 */

const RANK_DAMPING = 10;

const TITLE_ORDER: PaperSourceId[] = [
  'openalex',
  'semantic_scholar',
  'arxiv',
  'preprints',
  'crossref',
  'pubmed',
];
const AUTHOR_ORDER: PaperSourceId[] = [
  'openalex',
  'crossref',
  'semantic_scholar',
  'arxiv',
  'preprints',
  'pubmed',
];
const YEAR_ORDER: PaperSourceId[] = [
  'openalex',
  'crossref',
  'pubmed',
  'semantic_scholar',
  'arxiv',
  'preprints',
];
const VENUE_ORDER: PaperSourceId[] = [
  'openalex',
  'crossref',
  'pubmed',
  'semantic_scholar',
  'arxiv',
  'preprints',
];
const ID_ORDER: PaperSourceId[] = [
  'openalex',
  'crossref',
  'semantic_scholar',
  'pubmed',
  'arxiv',
  'preprints',
];
/** OpenAlex lowercases DOIs, so the publisher's own spelling is taken from the others first. */
const DOI_ORDER: PaperSourceId[] = [
  'crossref',
  'semantic_scholar',
  'pubmed',
  'arxiv',
  'preprints',
  'openalex',
];
const PDF_ORDER: PaperSourceId[] = [
  'arxiv',
  'preprints',
  'openalex',
  'semantic_scholar',
  'crossref',
  'pubmed',
];
const SOURCE_PREFIX: Record<PaperSourceId, string> = {
  openalex: 'openalex',
  crossref: 'crossref',
  arxiv: 'arxiv',
  preprints: 'preprint',
  semantic_scholar: 's2',
  pubmed: 'pmid',
};

export interface RankedPaper extends Paper {
  /** The merge score above; kept for tests and never sent. */
  score: number;
}

function keysOf(record: SourceRecord): string[] {
  const keys: string[] = [];
  if (record.doi) keys.push(`doi:${record.doi.toLowerCase()}`);
  if (record.arxivId) keys.push(`arxiv:${record.arxivId}`);
  const title = titleKey(record.title);
  if (title && record.firstFamily && record.year)
    keys.push(`title:${title}|${record.firstFamily}|${record.year}`);
  return keys;
}

function inOrder(
  records: SourceRecord[],
  order: PaperSourceId[],
): SourceRecord[] {
  return [...records].sort(
    (a, b) =>
      order.indexOf(a.source) - order.indexOf(b.source) || a.rank - b.rank,
  );
}

function first<T>(
  records: SourceRecord[],
  order: PaperSourceId[],
  pick: (record: SourceRecord) => T | null,
): T | null {
  for (const record of inOrder(records, order)) {
    const value = pick(record);
    if (value !== null && value !== undefined) return value;
  }
  return null;
}

function longest(
  records: SourceRecord[],
  pick: (record: SourceRecord) => string | null,
): string | null {
  let best: string | null = null;
  for (const record of inOrder(records, ID_ORDER)) {
    const value = pick(record);
    if (value && (!best || value.length > best.length)) best = value;
  }
  return best;
}

/** One paper from the records several indexes returned for it. */
export function combine(records: SourceRecord[]): RankedPaper {
  const titled = inOrder(records, TITLE_ORDER);
  const picked = (
    titled.find(
      (record) => !isShouting(record.title) && !record.title.includes('\ufffd'),
    ) ?? titled[0]
  ).title;
  const title = isShouting(picked) ? unshout(picked) : picked;
  const authors = inOrder(records, AUTHOR_ORDER)
    .reduce<string[]>(
      (best, record) =>
        record.authors.length > best.length ? record.authors : best,
      [],
    )
    .map((name) => (isShouting(name) ? unshout(name) : name));
  const venues = inOrder(records, VENUE_ORDER)
    .map((record) => record.venue)
    .filter((venue): venue is string => Boolean(venue));
  const venue = venues.find((name) => name !== 'arXiv') ?? venues[0] ?? null;
  const doi = first(records, DOI_ORDER, (record) => record.doi);
  const arxivId = first(records, ID_ORDER, (record) => record.arxivId);
  const pmid = first(records, ID_ORDER, (record) => record.pmid);
  const counts = records
    .map((record) => record.citationCount)
    .filter((count): count is number => count !== null);
  const sources = PAPER_SOURCES.filter((source) =>
    records.some((record) => record.source === source),
  );
  const bestRank = new Map<PaperSourceId, number>();
  for (const record of records) {
    bestRank.set(
      record.source,
      Math.min(bestRank.get(record.source) ?? Infinity, record.rank),
    );
  }
  let score = 0;
  for (const rank of bestRank.values()) score += 1 / (RANK_DAMPING + rank);
  const top = [...records].sort(
    (a, b) =>
      a.rank - b.rank ||
      ID_ORDER.indexOf(a.source) - ID_ORDER.indexOf(b.source),
  )[0];
  const id = doi
    ? `doi:${doi.toLowerCase()}`
    : arxivId
      ? `arxiv:${arxivId}`
      : pmid
        ? `pmid:${pmid}`
        : `${SOURCE_PREFIX[top.source]}:${top.sourceId}`;
  const pdfUrl = arxivId
    ? `https://arxiv.org/pdf/${arxivId}`
    : first(records, PDF_ORDER, (record) => record.pdfUrl);
  return {
    id,
    title,
    authors,
    year: first(records, YEAR_ORDER, (record) => record.year),
    venue,
    // arXiv's abstract is the authors' own text with its TeX intact; OpenAlex rebuilds abstracts from word lists that lose the math.
    abstract:
      first(records, ['arxiv'], (record) =>
        record.source === 'arxiv' ? record.abstract : null,
      ) ?? longest(records, (record) => record.abstract),
    doi,
    arxiv_id: arxivId,
    biblio: first(
      records,
      ['crossref', 'openalex'],
      (record) => record.biblio ?? null,
    ),
    arxiv_category: first(records, ['arxiv'], (record) =>
      record.source === 'arxiv' ? (record.arxivCategory ?? null) : null,
    ),
    pmid,
    sources,
    citation_count: counts.length ? Math.max(...counts) : null,
    open_access: {
      is_open: Boolean(arxivId) || records.some((record) => record.isOpen),
      pdf_url: pdfUrl,
    },
    url: doi
      ? `https://doi.org/${doi}`
      : arxivId
        ? `https://arxiv.org/abs/${arxivId}`
        : pmid
          ? `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`
          : first(records, ID_ORDER, (record) => record.url),
    score,
  };
}

/** Groups the records that are the same paper (see the rule above) and combines each group. */
export function mergeRecords(records: SourceRecord[]): RankedPaper[] {
  const parent = records.map((_, index) => index);
  const find = (index: number): number => {
    while (parent[index] !== index) {
      parent[index] = parent[parent[index]];
      index = parent[index];
    }
    return index;
  };
  const owner = new Map<string, number>();
  records.forEach((record, index) => {
    for (const key of keysOf(record)) {
      const seen = owner.get(key);
      if (seen === undefined) owner.set(key, index);
      else parent[find(index)] = find(seen);
    }
  });
  const groups = new Map<number, SourceRecord[]>();
  records.forEach((record, index) => {
    const root = find(index);
    groups.set(root, [...(groups.get(root) ?? []), record]);
  });
  return [...groups.values()].map(combine);
}

const descending = (a: number | null, b: number | null) => {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return b - a;
};

export function rankPapers(
  papers: RankedPaper[],
  sort: PaperSort,
): RankedPaper[] {
  return [...papers].sort((a, b) => {
    if (sort === 'recent')
      return descending(a.year, b.year) || b.score - a.score;
    if (sort === 'cited')
      return (
        descending(a.citation_count, b.citation_count) || b.score - a.score
      );
    return (
      b.score - a.score ||
      descending(a.citation_count, b.citation_count) ||
      descending(a.year, b.year)
    );
  });
}

/** Applies the filters to merged papers, for the indexes that cannot filter themselves: a known year outside the range, or a paper no index knows a free copy of, is left out. */
export function applyFilters(
  papers: RankedPaper[],
  filters: SearchFilters,
): RankedPaper[] {
  return papers.filter((paper) => {
    if (
      filters.yearFrom &&
      paper.year !== null &&
      paper.year < filters.yearFrom
    )
      return false;
    if (filters.yearTo && paper.year !== null && paper.year > filters.yearTo)
      return false;
    if (filters.openAccess && !paper.open_access.is_open) return false;
    return true;
  });
}

/** The public shape, without the score. */
export function publicPaper(paper: RankedPaper): Paper {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { score, ...rest } = paper;
  return rest;
}
