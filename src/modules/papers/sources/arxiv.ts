import type { PaperIdentifier } from '../identifiers';
import { cleanArxivId, cleanDoi, familyKey } from '../identifiers';
import type {
  SourceRecord,
  SourceSearchInput,
  SourceSearchResult,
} from '../paper.types';
import { SourceError, SourceLimiter } from '../source-http';
import {
  cleanTitle,
  decodeEntities,
  familyOf,
  plainText,
  texAccents,
  yearOf,
} from '../text';
import { PaperSource, queryString } from './source';

const BASE = 'https://export.arxiv.org/api/query';

function tag(entry: string, name: string): string | null {
  const match = new RegExp(
    `<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`,
    'i',
  ).exec(entry);
  return match ? match[1] : null;
}

const ARXIV_SKIP = new Set([
  'a',
  'an',
  'and',
  'andnot',
  'as',
  'at',
  'by',
  'for',
  'from',
  'in',
  'into',
  'is',
  'of',
  'on',
  'or',
  'the',
  'to',
  'via',
  'with',
]);

/** The words of a search as arXiv's query language wants them: each one searched in all fields and all required, with the characters its syntax reserves removed. */
export function arxivQuery(text: string): string {
  const words = text
    .split(/[^\p{L}\p{N}\-']+/u)
    .map((word) => word.replace(/^[-']+|[-']+$/g, ''))
    // arXiv requires every word given, so the little words of a phrase would only narrow it.
    .filter((word) => word && !ARXIV_SKIP.has(word.toLowerCase()))
    .slice(0, 12);
  return words.map((word) => `all:${word}`).join(' AND ');
}

export function parseArxivFeed(xml: string): SourceSearchResult {
  const totalText = tag(xml, 'opensearch:totalResults');
  const entries = xml.match(/<entry>[\s\S]*?<\/entry>/g) ?? [];
  const records: SourceRecord[] = [];
  for (const entry of entries) {
    const idUrl = tag(entry, 'id')?.trim() ?? '';
    // arXiv reports a malformed query as a single entry under its errors address.
    if (/\/api\/errors/i.test(idUrl)) {
      throw new SourceError('failed', 'arXiv refused the query.');
    }
    const arxivId = cleanArxivId(idUrl.split('/abs/')[1] ?? null);
    const title = cleanTitle(texAccents(tag(entry, 'title') ?? ''));
    if (!arxivId || !title) continue;
    const authors = (entry.match(/<author>[\s\S]*?<\/author>/g) ?? [])
      .map((author: string) => plainText(texAccents(tag(author, 'name') ?? '')))
      .filter((name): name is string => Boolean(name));
    const journal = plainText(tag(entry, 'arxiv:journal_ref'));
    const category =
      /<arxiv:primary_category\b[^>]*\bterm="([^"]+)"/i.exec(entry)?.[1] ??
      null;
    records.push({
      source: 'arxiv',
      sourceId: arxivId,
      rank: records.length,
      title,
      authors,
      firstFamily: familyKey(authors[0] ? familyOf(authors[0]) : null),
      year: yearOf(tag(entry, 'published')?.slice(0, 4)),
      venue: journal ?? 'arXiv',
      abstract: plainText(texAccents(tag(entry, 'summary') ?? '')),
      doi: cleanDoi(decodeEntities(tag(entry, 'arxiv:doi') ?? '')),
      arxivId,
      arxivCategory: category,
      pmid: null,
      citationCount: null,
      isOpen: true,
      pdfUrl: `https://arxiv.org/pdf/${arxivId}`,
      url: `https://arxiv.org/abs/${arxivId}`,
    });
  }
  const total = totalText ? parseInt(totalText, 10) : NaN;
  return { records, total: Number.isFinite(total) ? total : null };
}

/** The arXiv API (https://export.arxiv.org/api/query). Its terms ask for no more than one request every three seconds, one connection at a time, across everything a caller runs. */
export class ArxivSource extends PaperSource {
  readonly id = 'arxiv' as const;
  readonly timeoutMs = 10_000;
  protected readonly limiter = new SourceLimiter(3_000, 1);

  protected headers() {
    return { 'User-Agent': this.userAgent(), Accept: 'application/atom+xml' };
  }

  async search(input: SourceSearchInput): Promise<SourceSearchResult> {
    const words = arxivQuery(input.query);
    if (!words) return { records: [], total: 0 };
    let query = words;
    if (input.yearFrom || input.yearTo) {
      const from = `${input.yearFrom ?? 1991}01010000`;
      const to = `${input.yearTo ?? new Date().getUTCFullYear() + 1}12312359`;
      query = `(${words}) AND submittedDate:[${from} TO ${to}]`;
    }
    const url = `${BASE}?${queryString({
      search_query: query,
      start: (input.page - 1) * input.perPage,
      max_results: input.perPage,
      sortBy: input.sort === 'recent' ? 'submittedDate' : 'relevance',
      sortOrder: 'descending',
    })}`;
    return parseArxivFeed(await this.get(url, this.deadline()));
  }

  async lookup(id: PaperIdentifier): Promise<SourceRecord[]> {
    if (id.kind !== 'arxiv') return [];
    const url = `${BASE}?${queryString({ id_list: id.value, max_results: 1 })}`;
    return parseArxivFeed(await this.get(url, this.deadline())).records;
  }
}
