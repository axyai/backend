/**
 * Reads a BibTeX or biblatex file the way real files come: text and comments between entries, `@comment` and `@preamble` blocks, `@string` macros (with `#` joining), the month macros, values in braces, in quotes, or bare, entries in braces or parentheses, TeX accents and commands in every field, and fields BibTeX never defined (eprint, archivePrefix, primaryClass, doi, url, annote). An entry that cannot be read is reported with its place and the reason, and reading carries on at the next entry.
 */
import { cleanArxivId, cleanDoi, cleanPmid } from '../papers/identifiers';
import { emptyRecord, type CitationRecord, type WorkType } from './citation';
import { bibtexNames } from './names';
import { texToUnicode } from './tex';

export type ParsedEntry =
  | { ok: true; index: number; line: number; record: CitationRecord }
  | {
      ok: false;
      index: number;
      line: number;
      key: string | null;
      title: string | null;
      reason: string;
    };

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

const TYPE_OF: Record<string, WorkType> = {
  article: 'article',
  periodical: 'article',
  suppperiodical: 'article',
  book: 'book',
  mvbook: 'book',
  booklet: 'book',
  collection: 'book',
  mvcollection: 'book',
  proceedings: 'book',
  mvproceedings: 'book',
  reference: 'book',
  inbook: 'chapter',
  incollection: 'chapter',
  suppbook: 'chapter',
  suppcollection: 'chapter',
  inreference: 'chapter',
  inproceedings: 'conference',
  conference: 'conference',
  phdthesis: 'thesis',
  mastersthesis: 'thesis',
  thesis: 'thesis',
  techreport: 'report',
  report: 'report',
  unpublished: 'preprint',
  online: 'misc',
  electronic: 'misc',
  www: 'misc',
  misc: 'misc',
  manual: 'misc',
  patent: 'misc',
  software: 'misc',
  dataset: 'misc',
};

class Reader {
  index = 0;
  constructor(readonly text: string) {}

  get done() {
    return this.index >= this.text.length;
  }

  peek() {
    return this.text[this.index];
  }

  skipSpace() {
    while (!this.done) {
      const char = this.peek();
      if (/\s/.test(char)) this.index += 1;
      // A % comment inside an entry runs to the end of the line, as many tools allow.
      else if (char === '%') {
        const end = this.text.indexOf('\n', this.index);
        this.index = end < 0 ? this.text.length : end + 1;
      } else break;
    }
  }

  lineAt(position: number) {
    let line = 1;
    for (
      let index = 0;
      index < position && index < this.text.length;
      index += 1
    )
      if (this.text[index] === '\n') line += 1;
    return line;
  }
}

class EntryError extends Error {}

/** A braced value, nested braces kept; the reader stands on the opening brace. */
function readBraced(reader: Reader): string {
  const start = reader.index;
  let depth = 0;
  for (; reader.index < reader.text.length; reader.index += 1) {
    const char = reader.text[reader.index];
    if (char === '\\') {
      reader.index += 1;
      continue;
    }
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) {
        reader.index += 1;
        return reader.text.slice(start + 1, reader.index - 1);
      }
    } else if (
      char === '@' &&
      depth === 1 &&
      /\n\s*$/.test(
        reader.text.slice(Math.max(0, reader.index - 40), reader.index),
      )
    ) {
      // An @ at the start of a line inside an open brace is the next entry: this one was never closed.
      break;
    }
  }
  throw new EntryError('A brace is opened and never closed.');
}

/** A quoted value; braces inside it may hold quotes. */
function readQuoted(reader: Reader): string {
  const start = reader.index;
  let depth = 0;
  for (
    reader.index += 1;
    reader.index < reader.text.length;
    reader.index += 1
  ) {
    const char = reader.text[reader.index];
    if (char === '\\') {
      reader.index += 1;
      continue;
    }
    if (char === '{') depth += 1;
    else if (char === '}') depth -= 1;
    else if (char === '"' && depth === 0) {
      reader.index += 1;
      return reader.text.slice(start + 1, reader.index - 1);
    } else if (
      char === '\n' &&
      /^\s*@\w+\s*[{(]/.test(
        reader.text.slice(reader.index + 1, reader.index + 40),
      )
    ) {
      break;
    }
  }
  throw new EntryError('A quotation mark is opened and never closed.');
}

function readName(reader: Reader): string {
  const match = /^[^\s"#%'(),={}]+/.exec(
    reader.text.slice(reader.index, reader.index + 200),
  );
  if (!match) return '';
  reader.index += match[0].length;
  return match[0];
}

/** A value: pieces joined by #, each braced, quoted, a number, or a macro. */
function readValue(reader: Reader, macros: Map<string, string>): string {
  let value = '';
  for (;;) {
    reader.skipSpace();
    const char = reader.peek();
    if (char === '{') value += readBraced(reader);
    else if (char === '"') value += readQuoted(reader);
    else {
      const name = readName(reader);
      if (!name) throw new EntryError('A field has no value.');
      if (/^\d+$/.test(name)) value += name;
      else {
        const known = macros.get(name.toLowerCase());
        // An undefined macro is kept as its name, as BibTeX does after warning.
        value += known ?? name;
      }
    }
    reader.skipSpace();
    if (reader.peek() === '#') {
      reader.index += 1;
      continue;
    }
    return value;
  }
}

/** The fields of an entry body, up to its closing delimiter. */
function readFields(
  reader: Reader,
  close: string,
  macros: Map<string, string>,
): Map<string, string> {
  const fields = new Map<string, string>();
  for (;;) {
    reader.skipSpace();
    if (reader.done)
      throw new EntryError(
        'The entry is cut off: a brace or a quotation mark in it is never closed, so the file ends inside it.',
      );
    const char = reader.peek();
    if (char === close) {
      reader.index += 1;
      return fields;
    }
    if (char === ',') {
      reader.index += 1;
      continue;
    }
    // The next entry starts before this one closed: what was read is kept, as most tools do.
    if (char === '@') return fields;
    const name = readName(reader).toLowerCase();
    if (!name)
      throw new EntryError(
        `Unexpected “${char}” where a field name should be.`,
      );
    reader.skipSpace();
    if (reader.peek() !== '=') {
      // A bare word with no value (a stray key or a typo): skipped, reading carries on.
      continue;
    }
    reader.index += 1;
    const value = readValue(reader, macros);
    // A repeated field keeps its first value, as BibTeX does.
    if (!fields.has(name)) fields.set(name, value);
  }
}

/** Moves the reader to the next line that starts an entry. */
function skipToNextEntry(reader: Reader) {
  const next = /\n\s*@/g;
  next.lastIndex = reader.index;
  const match = next.exec(reader.text);
  reader.index = match ? match.index + 1 : reader.text.length;
}

export function parseBibtex(input: string): ParsedEntry[] {
  const reader = new Reader(
    input.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n'),
  );
  const macros = new Map<string, string>(
    MONTHS.map((month, index) => [month, String(index + 1)]),
  );
  const entries: ParsedEntry[] = [];
  let index = 0;
  while (!reader.done) {
    const at = reader.text.indexOf('@', reader.index);
    if (at < 0) break;
    reader.index = at + 1;
    const start = at;
    const typeMatch = /^\s*([A-Za-z]+)\s*/.exec(
      reader.text.slice(reader.index, reader.index + 60),
    );
    if (!typeMatch) continue;
    reader.index += typeMatch[0].length;
    const type = typeMatch[1].toLowerCase();
    const open = reader.peek();
    if (open !== '{' && open !== '(') continue;
    const close = open === '{' ? '}' : ')';
    if (type === 'comment') {
      try {
        if (open === '{') readBraced(reader);
        else skipToNextEntry(reader);
      } catch {
        skipToNextEntry(reader);
      }
      continue;
    }
    reader.index += 1;
    if (type === 'preamble') {
      try {
        readValue(reader, macros);
        reader.skipSpace();
        if (reader.peek() === close) reader.index += 1;
      } catch {
        skipToNextEntry(reader);
      }
      continue;
    }
    if (type === 'string') {
      try {
        const fields = readFields(reader, close, macros);
        for (const [name, value] of fields) macros.set(name, value);
      } catch {
        skipToNextEntry(reader);
      }
      continue;
    }
    const line = reader.lineAt(start);
    const place = index;
    index += 1;
    reader.skipSpace();
    const keyMatch = /^([^\s,{}()"=]*)\s*,/.exec(
      reader.text.slice(reader.index, reader.index + 300),
    );
    let key: string | null = null;
    if (keyMatch) {
      key = keyMatch[1] || null;
      reader.index += keyMatch[0].length;
    }
    try {
      const fields = readFields(reader, close, macros);
      const record = recordOf(type, key, fields);
      if (!record.title) {
        entries.push({
          ok: false,
          index: place,
          line,
          key,
          title: null,
          reason: 'The entry has no title.',
        });
      } else entries.push({ ok: true, index: place, line, record });
    } catch (error) {
      entries.push({
        ok: false,
        index: place,
        line,
        key,
        title: null,
        reason:
          error instanceof EntryError
            ? error.message
            : 'The entry could not be read.',
      });
      reader.index = start + 1;
      skipToNextEntry(reader);
    }
  }
  return entries;
}

const text = (value: string | undefined) => {
  const out = texToUnicode(value);
  return out || null;
};

function yearOf(fields: Map<string, string>): number | null {
  const raw = fields.get('year') ?? fields.get('date') ?? '';
  const match = /(1[5-9]\d\d|20\d\d|21\d\d)/.exec(raw);
  return match ? Number(match[1]) : null;
}

function monthOf(fields: Map<string, string>): number | null {
  const raw = (fields.get('month') ?? '').trim().toLowerCase();
  if (raw) {
    const named = MONTHS.indexOf(raw.slice(0, 3));
    if (named >= 0) return named + 1;
    const number = Number(raw);
    if (Number.isInteger(number) && number >= 1 && number <= 12) return number;
  }
  const date = /^\d{4}-(\d{2})/.exec(fields.get('date') ?? '');
  return date ? Number(date[1]) : null;
}

/** The arXiv id an entry names, wherever it puts it: eprint with archivePrefix arXiv (or an id that can only be arXiv's), an arxiv field, a journal written "arXiv preprint arXiv:…", or an arxiv.org address. */
function arxivOf(fields: Map<string, string>): string | null {
  const prefix = (
    fields.get('archiveprefix') ??
    fields.get('eprinttype') ??
    ''
  ).toLowerCase();
  const eprint = fields.get('eprint');
  if (eprint && (prefix === 'arxiv' || !prefix)) {
    const id = cleanArxivId(eprint.replace(/^arxiv:/i, ''));
    if (id) return id;
  }
  const own = fields.get('arxiv') ?? fields.get('arxivid');
  if (own) {
    const id = cleanArxivId(own.replace(/^arxiv:/i, ''));
    if (id) return id;
  }
  for (const name of ['journal', 'note', 'howpublished', 'url']) {
    const value = fields.get(name) ?? '';
    const match =
      /arxiv[:\s]*(\d{4}\.\d{4,5}(?:v\d+)?|[a-z-]+(?:\.[A-Z]{2})?\/\d{7}(?:v\d+)?)/i.exec(
        value,
      ) ??
      /arxiv\.org\/(?:abs|pdf)\/([^\s}]+?)(?:\.pdf)?(?:[\s}]|$)/i.exec(value);
    if (match) {
      const id = cleanArxivId(match[1]);
      if (id) return id;
    }
  }
  return null;
}

function doiOf(fields: Map<string, string>): string | null {
  const own = cleanDoi(texToUnicode(fields.get('doi')).replace(/\s+/g, ''));
  if (own) return own;
  const url = fields.get('url') ?? '';
  return /doi\.org\//i.test(url) ? cleanDoi(url.trim()) : null;
}

function recordOf(
  type: string,
  key: string | null,
  fields: Map<string, string>,
): CitationRecord {
  const record = emptyRecord();
  record.key = key;
  let kind = TYPE_OF[type] ?? 'misc';
  record.title = text(fields.get('title'));
  record.authors = bibtexNames(fields.get('author'));
  record.editors = bibtexNames(fields.get('editor'));
  record.year = yearOf(fields);
  record.month = monthOf(fields);
  record.doi = doiOf(fields);
  record.arxivId = arxivOf(fields);
  const category = text(
    fields.get('primaryclass') ?? fields.get('eprintclass'),
  );
  record.arxivCategory =
    category && /^[a-z-]+(\.[A-Za-z-]+)?$/.test(category) ? category : null;
  record.pmid = cleanPmid(fields.get('pmid') ?? null);
  const journal = text(fields.get('journal') ?? fields.get('journaltitle'));
  const isArxivJournal = journal ? /^arxiv\b/i.test(journal) : false;
  record.venue =
    (isArxivJournal ? null : journal) ??
    text(fields.get('booktitle')) ??
    text(fields.get('school')) ??
    text(fields.get('institution')) ??
    text(fields.get('organization')) ??
    null;
  record.volume = text(fields.get('volume'));
  record.issue = text(fields.get('number') ?? fields.get('issue'));
  record.pages = text(fields.get('pages'))?.replace(/\s*[–—]\s*/g, '–') ?? null;
  record.publisher = text(fields.get('publisher'));
  record.edition = text(fields.get('edition'));
  record.isbn = text(fields.get('isbn'));
  record.issn = text(fields.get('issn'));
  const url = texToUnicode(fields.get('url')).replace(/\s+/g, '');
  record.url = /^https?:\/\//i.test(url) ? url : null;
  record.abstract = text(fields.get('abstract'));
  record.note = text(fields.get('annote') ?? fields.get('annotation'));
  record.keywords = (texToUnicode(fields.get('keywords')) || '')
    .split(/[,;]/)
    .map((word) => word.trim())
    .filter(Boolean)
    .slice(0, 30);
  // A preprint written as an article in "arXiv preprint" or as misc with only an eprint is a preprint.
  if (
    (kind === 'article' && isArxivJournal) ||
    (kind === 'misc' && record.arxivId && !record.venue)
  )
    kind = 'preprint';
  record.type = kind;
  return record;
}
