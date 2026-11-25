/**
 * Reads RIS files as reference managers and publishers write them: `TY  - JOUR` opens a record and `ER  -` closes it, one tag per line, with the tolerance real files need (a byte-order mark, Windows line ends, a missing space around the dash, lines that continue the one before, a last record with no ER, and the several tags different tools use for the same field).
 */
import { cleanArxivId, cleanDoi, cleanPmid } from '../papers/identifiers';
import { emptyRecord, type CitationRecord, type WorkType } from './citation';
import type { ParsedEntry } from './bibtex';
import { familyFirstToDisplay } from './names';

const TYPE_OF: Record<string, WorkType> = {
  JOUR: 'article',
  JFULL: 'article',
  MGZN: 'article',
  NEWS: 'article',
  EJOUR: 'article',
  INPR: 'preprint',
  UNPB: 'preprint',
  MANSCPT: 'preprint',
  BOOK: 'book',
  EBOOK: 'book',
  EDBOOK: 'book',
  CHAP: 'chapter',
  ECHAP: 'chapter',
  CONF: 'conference',
  CPAPER: 'conference',
  THES: 'thesis',
  RPRT: 'report',
  GEN: 'misc',
  ELEC: 'misc',
  WEB: 'misc',
  DATA: 'misc',
  COMP: 'misc',
};

const TAG_LINE = /^([A-Z][A-Z0-9])\s{0,2}-\s?(.*)$/;

interface RawRecord {
  line: number;
  fields: Map<string, string[]>;
  closed: boolean;
}

function records(text: string): { raw: RawRecord[]; strays: number[] } {
  const lines = text
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .split('\n');
  const raw: RawRecord[] = [];
  const strays: number[] = [];
  let current: RawRecord | null = null;
  let lastTag: string | null = null;
  lines.forEach((line, index) => {
    const match = TAG_LINE.exec(line.trimEnd());
    if (!match) {
      // A line without a tag continues the field before it (long abstracts are wrapped this way).
      if (current && lastTag && line.trim()) {
        const values = current.fields.get(lastTag)!;
        values[values.length - 1] =
          `${values[values.length - 1]} ${line.trim()}`;
      }
      return;
    }
    const [, tag, value] = match;
    if (tag === 'TY') {
      if (current) raw.push(current);
      current = {
        line: index + 1,
        fields: new Map([['TY', [value.trim()]]]),
        closed: false,
      };
      lastTag = 'TY';
      return;
    }
    if (tag === 'ER') {
      if (current) {
        current.closed = true;
        raw.push(current);
      }
      current = null;
      lastTag = null;
      return;
    }
    if (!current) {
      strays.push(index + 1);
      return;
    }
    const values = current.fields.get(tag) ?? [];
    values.push(value.trim());
    current.fields.set(tag, values);
    lastTag = tag;
  });
  if (current) raw.push(current);
  return { raw, strays: [...new Set(strays)] };
}

const first = (fields: Map<string, string[]>, ...tags: string[]) => {
  for (const tag of tags) {
    const value = fields.get(tag)?.find((entry) => entry.trim());
    if (value) return value.trim();
  }
  return null;
};
const all = (fields: Map<string, string[]>, ...tags: string[]) =>
  tags.flatMap((tag) => fields.get(tag) ?? []).filter((entry) => entry.trim());

function recordOf(fields: Map<string, string[]>): CitationRecord {
  const record = emptyRecord();
  const type = (first(fields, 'TY') ?? 'GEN').toUpperCase();
  record.type = TYPE_OF[type] ?? 'misc';
  record.key = first(fields, 'ID');
  record.title = first(fields, 'TI', 'T1', 'CT', 'BT');
  record.authors = all(fields, 'AU', 'A1')
    .map(familyFirstToDisplay)
    .filter((name): name is string => Boolean(name));
  record.editors = all(fields, 'ED', 'A2')
    .map(familyFirstToDisplay)
    .filter((name): name is string => Boolean(name));
  const date = first(fields, 'PY', 'Y1', 'DA', 'Y2') ?? '';
  const year = /(1[5-9]\d\d|20\d\d|21\d\d)/.exec(date);
  record.year = year ? Number(year[1]) : null;
  const month = /^\d{4}\/(\d{1,2})/.exec(first(fields, 'DA', 'PY', 'Y1') ?? '');
  record.month =
    month && Number(month[1]) >= 1 && Number(month[1]) <= 12
      ? Number(month[1])
      : null;
  record.venue =
    first(fields, 'T2', 'JO', 'JF', 'JA', 'J2', 'T3') ??
    (record.type === 'chapter' || record.type === 'conference'
      ? first(fields, 'BT')
      : null);
  if (record.venue && record.title === record.venue) record.venue = null;
  record.volume = first(fields, 'VL');
  record.issue = first(fields, 'IS', 'CP');
  const start = first(fields, 'SP');
  const end = first(fields, 'EP');
  record.pages = start
    ? end && end !== start
      ? `${start}–${end}`
      : start
    : null;
  if (record.pages && /[-–]/.test(start ?? '') && !end)
    record.pages = start!.replace(/\s*-+\s*/, '–');
  record.publisher = first(fields, 'PB');
  record.edition = first(fields, 'ET');
  const sn = first(fields, 'SN');
  if (sn) {
    if (/^\d{4}-?\d{3}[\dXx]$/.test(sn)) record.issn = sn;
    else record.isbn = sn;
  }
  record.doi = cleanDoi(first(fields, 'DO', 'DI', 'M3') ?? '') ?? null;
  const urls = all(fields, 'UR', 'L1', 'L2', 'LK');
  for (const url of urls) {
    if (!record.doi && /doi\.org\//i.test(url)) record.doi = cleanDoi(url);
    const arxiv = /arxiv\.org\/(?:abs|pdf)\/([^\s]+?)(?:\.pdf)?$/i.exec(url);
    if (!record.arxivId && arxiv) record.arxivId = cleanArxivId(arxiv[1]);
  }
  record.url = urls.find((url) => /^https?:\/\//i.test(url)) ?? null;
  for (const value of all(fields, 'M1', 'N1', 'AN', 'C1')) {
    const arxiv =
      /arxiv[:\s]*(\d{4}\.\d{4,5}(?:v\d+)?|[a-z-]+(?:\.[A-Z]{2})?\/\d{7}(?:v\d+)?)/i.exec(
        value,
      );
    if (!record.arxivId && arxiv) record.arxivId = cleanArxivId(arxiv[1]);
    const pmid = /pmid[:\s]*(\d{1,9})/i.exec(value);
    if (!record.pmid && pmid) record.pmid = cleanPmid(pmid[1]);
  }
  if (!record.pmid && /pubmed/i.test(first(fields, 'DP') ?? ''))
    record.pmid = cleanPmid(first(fields, 'AN'));
  record.abstract = first(fields, 'AB', 'N2');
  // N1 is the person's note unless a tool used it for an identifier.
  const note = all(fields, 'N1').filter(
    (value) => !/^(arxiv|pmid)[:\s]/i.test(value.trim()),
  );
  record.note = note.length ? note.join('\n\n') : null;
  record.keywords = all(fields, 'KW').slice(0, 30);
  if (record.venue && /^arxiv\b/i.test(record.venue)) {
    record.venue = null;
    if (record.type === 'article' || record.type === 'misc')
      record.type = 'preprint';
  }
  if (record.type === 'misc' && record.arxivId && !record.venue)
    record.type = 'preprint';
  return record;
}

export function parseRis(text: string): ParsedEntry[] {
  const { raw } = records(text);
  return raw.map((entry, index) => {
    const record = recordOf(entry.fields);
    if (!record.title)
      return {
        ok: false as const,
        index,
        line: entry.line,
        key: record.key,
        title: null,
        reason: 'The record has no title (TI or T1).',
      };
    return { ok: true as const, index, line: entry.line, record };
  });
}

/** Whether text looks like RIS rather than BibTeX: a TY line before any @. */
export function looksLikeRis(text: string): boolean {
  // Only spaces and tabs may come before TY on its line. (With any white space allowed there, the pattern read a run of blank lines again from the start of each one.)
  const ty = /^[^\S\n]*TY\s{0,2}-/m.exec(text);
  if (!ty) return false;
  const at = text.search(/@[A-Za-z]+\s*[{(]/);
  return at < 0 || ty.index < at;
}
