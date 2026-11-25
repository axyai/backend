/**
 * Reads CSL JSON, the format Zotero, Pandoc, and citeproc share: a list of items (or one item) with CSL's own names for types and fields.
 */
import { cleanArxivId, cleanDoi, cleanPmid } from '../papers/identifiers';
import { emptyRecord, type CitationRecord, type WorkType } from './citation';
import type { ParsedEntry } from './bibtex';

const TYPE_OF: Record<string, WorkType> = {
  'article-journal': 'article',
  'article-magazine': 'article',
  'article-newspaper': 'article',
  article: 'preprint',
  manuscript: 'preprint',
  book: 'book',
  chapter: 'chapter',
  'entry-encyclopedia': 'chapter',
  'entry-dictionary': 'chapter',
  'paper-conference': 'conference',
  thesis: 'thesis',
  report: 'report',
};

const str = (value: unknown): string | null =>
  typeof value === 'string' && value.trim()
    ? value.trim()
    : typeof value === 'number'
      ? String(value)
      : null;

function names(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((name: unknown) => {
      if (!name || typeof name !== 'object') return null;
      const parts = name as Record<string, unknown>;
      const literal = str(parts.literal);
      if (literal) return literal;
      return (
        [
          str(parts.given),
          str(parts['non-dropping-particle']) ??
            str(parts['dropping-particle']),
          str(parts.family),
          str(parts.suffix),
        ]
          .filter(Boolean)
          .join(' ') || null
      );
    })
    .filter((name): name is string => Boolean(name));
}

function dateOf(value: unknown): { year: number | null; month: number | null } {
  if (!value || typeof value !== 'object') return { year: null, month: null };
  const parts = (value as { 'date-parts'?: unknown[][]; raw?: string })[
    'date-parts'
  ]?.[0];
  if (Array.isArray(parts)) {
    const year = Number(parts[0]);
    const month = Number(parts[1]);
    return {
      year: Number.isInteger(year) && year > 1000 ? year : null,
      month:
        Number.isInteger(month) && month >= 1 && month <= 12 ? month : null,
    };
  }
  const raw = (value as { raw?: string }).raw ?? '';
  const year = /(\d{4})/.exec(raw);
  return { year: year ? Number(year[1]) : null, month: null };
}

function recordOf(item: Record<string, unknown>): CitationRecord {
  const record = emptyRecord();
  record.type = TYPE_OF[str(item.type) ?? ''] ?? 'misc';
  record.key = str(item['citation-key']) ?? str(item.id);
  record.title = str(item.title);
  record.authors = names(item.author);
  record.editors = names(item.editor);
  const { year, month } = dateOf(item.issued);
  record.year = year;
  record.month = month;
  record.venue = str(item['container-title']);
  record.volume = str(item.volume);
  record.issue = str(item.issue);
  record.pages = str(item.page)?.replace(/\s*-+\s*/, '–') ?? null;
  record.publisher = str(item.publisher);
  record.edition = str(item.edition);
  record.isbn = str(item.ISBN);
  record.issn = str(item.ISSN);
  record.doi = cleanDoi(str(item.DOI));
  record.pmid = cleanPmid(str(item.PMID));
  const number = str(item.number) ?? '';
  const url = str(item.URL);
  record.arxivId =
    cleanArxivId(str(item.archive_location)) ??
    cleanArxivId(/^arxiv:(.+)$/i.exec(number)?.[1] ?? null) ??
    cleanArxivId(/arxiv\.org\/abs\/(.+)$/i.exec(url ?? '')?.[1] ?? null);
  record.url = url && /^https?:\/\//i.test(url) ? url : null;
  record.abstract = str(item.abstract);
  record.note = str(item.note);
  record.keywords = (str(item.keyword) ?? '')
    .split(/[,;]/)
    .map((word) => word.trim())
    .filter(Boolean)
    .slice(0, 30);
  if (
    record.type === 'preprint' &&
    record.venue &&
    !/^arxiv/i.test(record.venue)
  )
    record.type = 'article';
  if (record.venue && /^arxiv/i.test(record.venue)) record.venue = null;
  if (record.publisher && /^arxiv$/i.test(record.publisher))
    record.publisher = null;
  return record;
}

/** Null when the text is not JSON at all, so the caller can say which format it expected. */
export function parseCsl(text: string): ParsedEntry[] | null {
  let data: unknown;
  try {
    data = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
  const items = Array.isArray(data)
    ? data
    : data && typeof data === 'object'
      ? [data]
      : [];
  return items.map((item: unknown, index) => {
    if (!item || typeof item !== 'object')
      return {
        ok: false as const,
        index,
        line: 0,
        key: null,
        title: null,
        reason: 'This item is not an object.',
      };
    const record = recordOf(item as Record<string, unknown>);
    if (!record.title)
      return {
        ok: false as const,
        index,
        line: 0,
        key: record.key,
        title: null,
        reason: 'The item has no title.',
      };
    return { ok: true as const, index, line: 0, record };
  });
}
