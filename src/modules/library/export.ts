/**
 * Writes works as BibTeX, RIS, and CSL JSON. BibTeX is written to compile under plain BibTeX and biber alike: names family first, accented letters as TeX accents, the characters TeX reserves escaped, mathematics in titles kept exactly, capitals that are names held in braces, page ranges with an en dash (--), and arXiv preprints with eprint, archivePrefix, and primaryClass as arXiv asks. A published paper that is also on arXiv is written as the article with its eprint beside it.
 */
import { pageRange, type CitationRecord, type WorkType } from './citation';
import { bibtexNameOf, familyFirst, splitName } from './names';
import { protectTitle, unicodeToTex } from './tex';

export const EXPORT_FORMATS = ['bibtex', 'ris', 'csl'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

const MONTH_MACROS = [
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

function bibtexType(record: CitationRecord): string {
  switch (record.type) {
    case 'article':
      return record.venue ? 'article' : 'misc';
    case 'preprint':
      return 'misc';
    case 'book':
      return 'book';
    case 'chapter':
      return 'incollection';
    case 'conference':
      return 'inproceedings';
    case 'thesis':
      return 'phdthesis';
    case 'report':
      return 'techreport';
    default:
      return 'misc';
  }
}

const VENUE_FIELD: Partial<Record<string, string>> = {
  article: 'journal',
  incollection: 'booktitle',
  inproceedings: 'booktitle',
  phdthesis: 'school',
  techreport: 'institution',
};

/** One BibTeX entry. */
export function bibtexEntry(
  record: CitationRecord,
  options: { abstract?: boolean; note?: boolean } = {},
): string {
  const type = bibtexType(record);
  const fields: [string, string][] = [];
  const add = (name: string, value: string | null | undefined) => {
    if (value !== null && value !== undefined && value !== '')
      fields.push([name, value]);
  };
  const escape = unicodeToTex;
  add(
    'author',
    record.authors.map((name) => bibtexNameOf(name, escape)).join(' and '),
  );
  if (
    record.type === 'book' ||
    record.type === 'chapter' ||
    record.type === 'conference'
  )
    add(
      'editor',
      record.editors.map((name) => bibtexNameOf(name, escape)).join(' and '),
    );
  add('title', record.title ? protectTitle(record.title) : null);
  const venueField = VENUE_FIELD[type];
  if (venueField) add(venueField, record.venue ? escape(record.venue) : null);
  else if (type === 'misc' && record.venue && record.type !== 'preprint')
    add('howpublished', escape(record.venue));
  add('volume', record.volume ? escape(record.volume) : null);
  // A double issue (1-2) is a range, written with an en dash as BibTeX writes pages.
  add(
    'number',
    record.issue
      ? escape(record.issue.replace(/^(\d+)\s*[-–]\s*(\d+)$/, '$1\u2013$2'))
      : null,
  );
  const { start, end } = pageRange(record.pages);
  add(
    'pages',
    start ? (end ? `${escape(start)}--${escape(end)}` : escape(start)) : null,
  );
  add('year', record.year ? String(record.year) : null);
  add('publisher', record.publisher ? escape(record.publisher) : null);
  add('edition', record.edition ? escape(record.edition) : null);
  add('isbn', record.isbn ? escape(record.isbn) : null);
  add('issn', record.issn ? escape(record.issn) : null);
  // DOIs and arXiv ids are verbatim fields (biblatex and natbib link them as written), so they are never escaped.
  add('doi', record.doi ? record.doi.replace(/[{}]/g, '') : null);
  if (record.arxivId) {
    add('eprint', record.arxivId);
    add('archivePrefix', 'arXiv');
    add('primaryClass', record.arxivCategory);
  }
  // An address only when nothing else leads to the paper; doi and eprint are links in every style that prints them.
  if (!record.doi && !record.arxivId && record.url)
    add(
      'url',
      record.url.replace(/[{}\\]/g, (char) => encodeURIComponent(char)),
    );
  if (record.pmid) add('pmid', record.pmid);
  if (record.keywords.length)
    add('keywords', escape(record.keywords.join(', ')));
  if (options.abstract && record.abstract)
    add('abstract', escape(record.abstract));
  if (options.note && record.note) add('annote', escape(record.note));
  const width = Math.max(...fields.map(([name]) => name.length), 0);
  const month = record.month ? MONTH_MACROS[record.month - 1] : null;
  const body = fields.map(
    ([name, value]) => `  ${name.padEnd(width)} = {${value}}`,
  );
  // A month is a macro, written bare (month = mar), which every style formats.
  if (month)
    body.splice(
      body.findIndex((line) => line.trimStart().startsWith('year')) + 1,
      0,
      `  ${'month'.padEnd(width)} = ${month}`,
    );
  return `@${type}{${record.key ?? 'anon'},\n${body.join(',\n')},\n}`;
}

export function toBibtex(
  records: CitationRecord[],
  options: { abstract?: boolean; note?: boolean } = {},
): string {
  return (
    records.map((record) => bibtexEntry(record, options)).join('\n\n') +
    (records.length ? '\n' : '')
  );
}

const RIS_TYPE: Record<WorkType, string> = {
  article: 'JOUR',
  preprint: 'UNPB',
  book: 'BOOK',
  chapter: 'CHAP',
  conference: 'CPAPER',
  thesis: 'THES',
  report: 'RPRT',
  misc: 'GEN',
};

export function risEntry(
  record: CitationRecord,
  options: { abstract?: boolean; note?: boolean } = {},
): string {
  const lines: string[] = [];
  const add = (tag: string, value: string | null | undefined) => {
    if (value) lines.push(`${tag}  - ${value.replace(/\s*\n\s*/g, ' ')}`);
  };
  add(
    'TY',
    record.type === 'article' && !record.venue ? 'GEN' : RIS_TYPE[record.type],
  );
  add('ID', record.key);
  for (const name of record.authors) add('AU', familyFirst(name));
  for (const name of record.editors) add('ED', familyFirst(name));
  add('TI', record.title);
  if (record.type === 'chapter' || record.type === 'conference')
    add('T2', record.venue);
  else if (record.type === 'thesis' || record.type === 'report')
    add('PB', record.venue);
  else add('JO', record.venue);
  add('VL', record.volume);
  add('IS', record.issue);
  const { start, end } = pageRange(record.pages);
  add('SP', start);
  add('EP', end);
  add('PY', record.year ? String(record.year) : null);
  if (record.year && record.month)
    add('DA', `${record.year}/${String(record.month).padStart(2, '0')}`);
  if (!(record.type === 'thesis' || record.type === 'report'))
    add('PB', record.publisher);
  add('ET', record.edition);
  add('SN', record.isbn ?? record.issn);
  add('DO', record.doi);
  if (record.arxivId) {
    add('UR', `https://arxiv.org/abs/${record.arxivId}`);
    add(
      'M1',
      `arXiv:${record.arxivId}${record.arxivCategory ? ` [${record.arxivCategory}]` : ''}`,
    );
  } else if (record.url && !record.doi) add('UR', record.url);
  if (record.doi) add('UR', `https://doi.org/${record.doi}`);
  if (record.pmid) add('AN', `PMID:${record.pmid}`);
  for (const keyword of record.keywords) add('KW', keyword);
  if (options.abstract) add('AB', record.abstract);
  if (options.note) add('N1', record.note);
  lines.push('ER  - ');
  return lines.join('\n');
}

export function toRis(
  records: CitationRecord[],
  options: { abstract?: boolean; note?: boolean } = {},
): string {
  return (
    records.map((record) => risEntry(record, options)).join('\n\n') +
    (records.length ? '\n' : '')
  );
}

const CSL_TYPE: Record<WorkType, string> = {
  article: 'article-journal',
  preprint: 'article',
  book: 'book',
  chapter: 'chapter',
  conference: 'paper-conference',
  thesis: 'thesis',
  report: 'report',
  misc: 'document',
};

export type CslName = {
  family?: string;
  given?: string;
  suffix?: string;
  literal?: string;
};
export type CslItem = Record<string, unknown> & { id: string; type: string };

function cslName(display: string): CslName {
  const parts = splitName(display);
  if (parts.literal || !parts.given)
    return parts.literal ? { literal: parts.family } : { family: parts.family };
  return {
    family: parts.family,
    given: parts.given,
    ...(parts.suffix ? { suffix: parts.suffix } : {}),
  };
}

export function cslItem(
  record: CitationRecord,
  options: { abstract?: boolean; note?: boolean } = {},
): CslItem {
  const item: CslItem = {
    id: record.key ?? 'anon',
    type:
      record.type === 'article' && !record.venue
        ? 'article'
        : CSL_TYPE[record.type],
  };
  const set = (name: string, value: unknown) => {
    if (
      value !== null &&
      value !== undefined &&
      value !== '' &&
      !(Array.isArray(value) && value.length === 0)
    )
      item[name] = value;
  };
  set('title', record.title);
  set('author', record.authors.map(cslName));
  set('editor', record.editors.map(cslName));
  set('container-title', record.venue);
  set('volume', record.volume);
  set('issue', record.issue);
  const { start, end } = pageRange(record.pages);
  set('page', start ? (end ? `${start}-${end}` : start) : null);
  if (record.year)
    set('issued', {
      'date-parts': [
        record.month ? [record.year, record.month] : [record.year],
      ],
    });
  set(
    'publisher',
    record.type === 'preprint' && record.arxivId && !record.publisher
      ? 'arXiv'
      : record.publisher,
  );
  set('edition', record.edition);
  set('ISBN', record.isbn);
  set('ISSN', record.issn);
  set('DOI', record.doi);
  if (record.arxivId) {
    set('number', `arXiv:${record.arxivId}`);
    set('archive', 'arXiv');
    set('archive_location', record.arxivId);
  }
  set('PMID', record.pmid);
  set(
    'URL',
    record.doi
      ? `https://doi.org/${record.doi}`
      : record.arxivId
        ? `https://arxiv.org/abs/${record.arxivId}`
        : record.url,
  );
  set('keyword', record.keywords.join(', '));
  if (options.abstract) set('abstract', record.abstract);
  if (options.note) set('note', record.note);
  return item;
}

export function toCsl(
  records: CitationRecord[],
  options: { abstract?: boolean; note?: boolean } = {},
): string {
  return `${JSON.stringify(
    records.map((record) => cslItem(record, options)),
    null,
    2,
  )}\n`;
}

export function exportRecords(
  format: ExportFormat,
  records: CitationRecord[],
  options: { abstract?: boolean; note?: boolean } = {},
): string {
  if (format === 'ris') return toRis(records, options);
  if (format === 'csl') return toCsl(records, options);
  return toBibtex(records, options);
}

export const EXPORT_FILE: Record<
  ExportFormat,
  { extension: string; type: string }
> = {
  bibtex: { extension: 'bib', type: 'application/x-bibtex' },
  ris: { extension: 'ris', type: 'application/x-research-info-systems' },
  csl: { extension: 'json', type: 'application/vnd.citationstyles.csl+json' },
};
