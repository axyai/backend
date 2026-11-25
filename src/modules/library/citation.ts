/**
 * One work as the importers read it and the exporters write it, whatever the file format, and the citation keys LaTeX cites it by.
 */
import { familyName } from './names';
import { asciiFold, splitMath } from './tex';

/** The kinds of work the formats share. Each format's own types map onto these. */
export const WORK_TYPES = [
  'article',
  'preprint',
  'book',
  'chapter',
  'conference',
  'thesis',
  'report',
  'misc',
] as const;
export type WorkType = (typeof WORK_TYPES)[number];

export interface CitationRecord {
  type: WorkType;
  /** The key the file gave it, when it gave one. */
  key: string | null;
  title: string | null;
  /** Display names in byline order. */
  authors: string[];
  editors: string[];
  year: number | null;
  month: number | null;
  /** The journal, the proceedings or book a chapter is in, or the school of a thesis. */
  venue: string | null;
  volume: string | null;
  issue: string | null;
  pages: string | null;
  publisher: string | null;
  edition: string | null;
  isbn: string | null;
  issn: string | null;
  doi: string | null;
  arxivId: string | null;
  arxivCategory: string | null;
  pmid: string | null;
  url: string | null;
  abstract: string | null;
  /** The person's own note (BibTeX annote, RIS N1). */
  note: string | null;
  keywords: string[];
}

export function emptyRecord(): CitationRecord {
  return {
    type: 'misc',
    key: null,
    title: null,
    authors: [],
    editors: [],
    year: null,
    month: null,
    venue: null,
    volume: null,
    issue: null,
    pages: null,
    publisher: null,
    edition: null,
    isbn: null,
    issn: null,
    doi: null,
    arxivId: null,
    arxivCategory: null,
    pmid: null,
    url: null,
    abstract: null,
    note: null,
    keywords: [],
  };
}

/** Words a citation key passes over to reach the first word that says something. */
const KEY_SKIP = new Set([
  'a',
  'an',
  'the',
  'on',
  'of',
  'in',
  'and',
  'for',
  'to',
  'with',
  'from',
  'about',
  'some',
  'into',
  'over',
  'at',
  'by',
  'as',
  'is',
  'are',
  'its',
  'how',
  'why',
  'what',
  'uber',
  'ueber',
  'die',
  'der',
  'das',
  'den',
  'des',
  'ein',
  'eine',
  'einer',
  'zur',
  'zum',
  'und',
  'le',
  'la',
  'les',
  'sur',
  'du',
  'de',
  'des',
  'une',
  'un',
  'et',
]);

/** Characters a BibTeX key may not hold. */
export const KEY_PATTERN = /^[^\s,{}()"#%'=\\~]{1,100}$/;

/** family + year + first word of the title that is not a little word, in ASCII: noether1921idealtheorie. Mathematics in the title is passed over. */
export function baseCiteKey(input: {
  authors: string[];
  year: number | null;
  title: string | null;
}): string {
  const family = input.authors.length
    ? asciiFold(familyName(input.authors[0]))
    : '';
  const words = splitMath(input.title ?? '')
    .filter((_, index) => index % 2 === 0)
    .join(' ')
    .split(/[\s\-–—/:]+/)
    .map(asciiFold)
    .filter(Boolean);
  const word =
    words.find((part) => !KEY_SKIP.has(part) && part.length > 1) ?? '';
  const key = `${family || 'anon'}${input.year ?? ''}${word.slice(0, 20)}`;
  return key.slice(0, 60);
}

/** The first key not taken: the base, then the base with a, b, … z, then with 2, 3, …. `taken` holds keys already used, compared without regard to case (BibTeX compares keys that way), and the chosen key is added to it. */
export function uniqueCiteKey(base: string, taken: Set<string>): string {
  const free = (key: string) => !taken.has(key.toLowerCase());
  let key = base;
  if (!free(key)) {
    key = '';
    for (const letter of 'abcdefghijklmnopqrstuvwxyz') {
      if (free(`${base}${letter}`)) {
        key = `${base}${letter}`;
        break;
      }
    }
    for (let n = 2; !key; n += 1) if (free(`${base}${n}`)) key = `${base}${n}`;
  }
  taken.add(key.toLowerCase());
  return key;
}

/** A key from a file, kept when it is a valid BibTeX key and not taken; otherwise one made from the work. */
export function chooseCiteKey(
  record: Pick<CitationRecord, 'key' | 'authors' | 'year' | 'title'>,
  taken: Set<string>,
): string {
  const own = record.key?.trim();
  if (own && KEY_PATTERN.test(own) && !taken.has(own.toLowerCase())) {
    taken.add(own.toLowerCase());
    return own;
  }
  return uniqueCiteKey(baseCiteKey(record), taken);
}

/** Pages as BibTeX writes a range (24--66); RIS and CSL split or join it themselves. */
export function pageRange(pages: string | null): {
  start: string | null;
  end: string | null;
} {
  if (!pages) return { start: null, end: null };
  const [start, end] = pages
    .split(/\s*(?:--|–|—|-)\s*/)
    .map((part) => part.trim());
  return { start: start || null, end: end || null };
}
