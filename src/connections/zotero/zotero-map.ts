/**
 * A Zotero item as the library reads it: its type, title, people, date, venue, and identifiers as a CitationRecord (the shape every import shares, modules/library/citation.ts), its tags, and whether an attachment is a PDF Axya can fetch. Pure: no network, no database. A DOI or an arXiv id found anywhere Zotero keeps one (its own field, `extra`, the archive id, the address) is what lets the library's matching fill in the rest from the indexes.
 */
import {
  cleanArxivId,
  cleanDoi,
  cleanPmid,
} from '../../modules/papers/identifiers';
import {
  emptyRecord,
  type CitationRecord,
  type WorkType,
} from '../../modules/library/citation';
import type { ZoteroCollection, ZoteroItemData } from '../providers/zotero';

/** Item types that are not works: they belong to an item or stand for nothing to cite. */
const NOT_WORKS = new Set(['attachment', 'note', 'annotation']);

const TYPE_OF: Record<string, WorkType> = {
  journalArticle: 'article',
  magazineArticle: 'article',
  newspaperArticle: 'article',
  preprint: 'preprint',
  manuscript: 'preprint',
  book: 'book',
  bookSection: 'chapter',
  encyclopediaArticle: 'chapter',
  dictionaryEntry: 'chapter',
  conferencePaper: 'conference',
  thesis: 'thesis',
  report: 'report',
};

/** People Zotero lists who are not the work's authors. */
const NOT_AUTHORS = new Set([
  'editor',
  'seriesEditor',
  'translator',
  'reviewedAuthor',
  'bookAuthor',
]);

const MONTHS = [
  'jan',
  'feb',
  'mar',
  'apr',
  'may',
  'jun',
  'jul',
  'aug',
  'sep',
  'oct',
  'nov',
  'dec',
];

/** A tag name at most this long, and at most this many tags from one item. */
export const TAG_CHARS = 60;
export const ITEM_TAGS = 30;
export const FOLDER_CHARS = 120;

const text = (value: unknown, max = 1_000): string | null => {
  if (typeof value !== 'string') return null;
  const trimmed = value.replace(/\s+/g, ' ').trim();
  return trimmed ? trimmed.slice(0, max) : null;
};

/** Whether an item is a work (an article, a book, a preprint …) rather than an attachment or a note. */
export function isWork(data: ZoteroItemData): boolean {
  return typeof data.itemType === 'string' && !NOT_WORKS.has(data.itemType);
}

/** Whether an attachment is a PDF stored at Zotero, which the API can hand over; a linked file lives only on the person's computer. */
export function isStoredPdf(data: ZoteroItemData): boolean {
  return (
    data.itemType === 'attachment' &&
    data.contentType === 'application/pdf' &&
    (data.linkMode === 'imported_file' || data.linkMode === 'imported_url') &&
    typeof data.parentItem === 'string'
  );
}

/** The year and month in Zotero's free-text date ("2021-03-15", "March 2021", "2021"). */
export function dateOf(date: string | undefined): {
  year: number | null;
  month: number | null;
} {
  const value = date ?? '';
  const iso = /\b(\d{4})-(\d{2})(?:-\d{2})?\b/.exec(value);
  if (iso) {
    const month = Number(iso[2]);
    return {
      year: Number(iso[1]),
      month: month >= 1 && month <= 12 ? month : null,
    };
  }
  const year = /\b(1[5-9]\d\d|2[01]\d\d)\b/.exec(value);
  const name =
    /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\b/i.exec(
      value,
    );
  return {
    year: year ? Number(year[1]) : null,
    month: name ? MONTHS.indexOf(name[1].toLowerCase()) + 1 : null,
  };
}

/** `Key: value` lines of Zotero's `extra` field, by lower-cased key. */
function extraFields(extra: string | undefined): Map<string, string> {
  const fields = new Map<string, string>();
  for (const line of (extra ?? '').split('\n')) {
    const match = /^\s*([A-Za-z][A-Za-z ]{0,30}):\s*(.+?)\s*$/.exec(line);
    if (match && !fields.has(match[1].toLowerCase()))
      fields.set(match[1].toLowerCase(), match[2]);
  }
  return fields;
}

const nameOf = (creator: {
  firstName?: string;
  lastName?: string;
  name?: string;
}) =>
  text(creator.name, 300) ??
  text([creator.firstName, creator.lastName].filter(Boolean).join(' '), 300);

/** The work as the library records it; null for an item that is not a work or has no title. */
export function citationOf(data: ZoteroItemData): CitationRecord | null {
  if (!isWork(data)) return null;
  const title = text(data.title);
  if (!title) return null;
  const extra = extraFields(data.extra);
  const record = emptyRecord();
  record.type = TYPE_OF[data.itemType ?? ''] ?? 'misc';
  record.key = text(extra.get('citation key'), 100);
  record.title = title;
  for (const creator of data.creators ?? []) {
    const name = nameOf(creator);
    if (!name) continue;
    if (
      creator.creatorType === 'editor' ||
      creator.creatorType === 'seriesEditor'
    )
      record.editors.push(name);
    else if (!NOT_AUTHORS.has(creator.creatorType ?? ''))
      record.authors.push(name);
  }
  const { year, month } = dateOf(data.date);
  record.year = year;
  record.month = month;
  record.venue =
    text(data.publicationTitle, 500) ??
    text(data.proceedingsTitle, 500) ??
    text(data.bookTitle, 500) ??
    text(data.conferenceName, 500) ??
    text(data.university, 500) ??
    text(data.institution, 500) ??
    text(data.repository, 500);
  record.volume = text(data.volume, 50);
  record.issue = text(data.issue, 50);
  record.pages = text(data.pages, 50)?.replace(/\s*-+\s*/, '–') ?? null;
  record.publisher = text(data.publisher, 300);
  record.edition = text(data.edition, 50);
  record.isbn = text(data.ISBN, 50);
  record.issn = text(data.ISSN, 50);
  const url = text(data.url, 2_000);
  record.url = url && /^https?:\/\//i.test(url) ? url : null;
  record.doi = cleanDoi(text(data.DOI, 300)) ?? cleanDoi(extra.get('doi'));
  record.arxivId =
    cleanArxivId(text(data.archiveID, 100)) ??
    cleanArxivId(extra.get('arxiv')) ??
    cleanArxivId(
      /arxiv\.org\/(?:abs|pdf)\/([^?#]+?)(?:\.pdf)?$/i.exec(url ?? '')?.[1] ??
        null,
    ) ??
    // arXiv's own DOI names the preprint.
    cleanArxivId(text(data.DOI, 300));
  record.pmid = cleanPmid(extra.get('pmid'));
  record.abstract = text(data.abstractNote, 20_000);
  // arXiv is where a preprint is, not a venue.
  if (record.venue && /^arxiv\b/i.test(record.venue)) record.venue = null;
  if (record.publisher && /^arxiv\b/i.test(record.publisher))
    record.publisher = null;
  if (record.type === 'preprint' && record.venue) record.type = 'article';
  return record;
}

/** An item's tag names: trimmed, at most TAG_CHARS each and ITEM_TAGS in all, each once whatever its case. */
export function tagsOf(data: ZoteroItemData): string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const entry of data.tags ?? []) {
    const name = text(entry?.tag, TAG_CHARS);
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    names.push(name);
    if (names.length >= ITEM_TAGS) break;
  }
  return names;
}

/** A collection's name as a folder's. */
export function folderName(collection: ZoteroCollection): string {
  return text(collection.data.name, FOLDER_CHARS) ?? 'Untitled collection';
}

/** The collections in an order that puts every parent before its children, so a folder exists before the folders inside it. A parent outside the list (unchanged, or gone) does not hold its children back. */
export function parentsFirst(
  collections: ZoteroCollection[],
): ZoteroCollection[] {
  const byKey = new Map(collections.map((c) => [c.key, c]));
  const placed = new Set<string>();
  const order: ZoteroCollection[] = [];
  const place = (collection: ZoteroCollection, path: Set<string>) => {
    if (placed.has(collection.key) || path.has(collection.key)) return;
    path.add(collection.key);
    const parent = collection.data.parentCollection;
    if (typeof parent === 'string' && byKey.has(parent))
      place(byKey.get(parent)!, path);
    placed.add(collection.key);
    order.push(collection);
  };
  for (const collection of collections) place(collection, new Set());
  return order;
}
