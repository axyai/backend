/**
 * Turning papers into catalogue rows and library rows into what the routes answer and the exporters write. Pure: no Prisma client, no Nest.
 */
import { randomUUID } from 'node:crypto';
import {
  cleanArxivId,
  cleanDoi,
  familyKey,
  parseIdentifier,
  titleKey,
} from '../papers/identifiers';
import type { Paper } from '../papers/paper.types';
import {
  emptyRecord,
  type CitationRecord,
  type WorkType,
  WORK_TYPES,
} from './citation';
import { familyName } from './names';
import type { ItemView, PaperView, ReadStatus } from './library.types';

/** The columns of a catalogue row a paper search result fills. Only ever called with a paper the server fetched itself. */
export function catalogueData(paper: Paper) {
  return {
    paper_key: paper.id,
    doi: paper.doi,
    arxiv_id: paper.arxiv_id,
    pmid: paper.pmid,
    title: paper.title,
    authors: paper.authors,
    authors_text: paper.authors.join(', '),
    first_author: paper.authors.length
      ? familyKey(familyName(paper.authors[0]))
      : null,
    sort_title: titleKey(paper.title),
    year: paper.year,
    venue: paper.venue,
    abstract: paper.abstract,
    url: paper.url,
    pdf_url: paper.open_access.pdf_url,
    is_open: paper.open_access.is_open,
    arxiv_category: paper.arxiv_category ?? null,
    details: biblioDetails(paper),
    snapshot: JSON.parse(JSON.stringify(paper)) as object,
    origin: 'index',
  };
}

/** Volume, issue, and pages from search, as `details` holds them; undefined (leave the column alone) when search gave none. */
function biblioDetails(paper: Paper): Record<string, string> | undefined {
  if (!paper.biblio) return undefined;
  const details: Record<string, string> = {};
  if (paper.biblio.volume) details.volume = paper.biblio.volume;
  if (paper.biblio.issue) details.issue = paper.biblio.issue;
  if (paper.biblio.pages)
    details.pages = paper.biblio.pages.replace(/\s*-+\s*/, '–');
  return Object.keys(details).length ? details : undefined;
}

/** The details a citation needs beyond what search carries, as stored in `details`. */
export function detailsOf(record: CitationRecord) {
  const details: Record<string, string | number> = { type: record.type };
  for (const [name, value] of [
    ['volume', record.volume],
    ['issue', record.issue],
    ['pages', record.pages],
    ['publisher', record.publisher],
    ['edition', record.edition],
    ['isbn', record.isbn],
    ['issn', record.issn],
    ['month', record.month],
  ] as const)
    if (value !== null && value !== undefined && value !== '')
      details[name] = value;
  if (record.editors.length) details.editors = record.editors.join('; ');
  return details;
}

/** The identifier a person's own record names, for matching with the indexes: a DOI first, then an arXiv id. */
export function pendingKeyOf(
  record: Pick<CitationRecord, 'doi' | 'arxivId'>,
): string | null {
  const doi = cleanDoi(record.doi);
  if (doi) return `doi:${doi.toLowerCase()}`;
  const arxiv = cleanArxivId(record.arxivId);
  return arxiv ? `arxiv:${arxiv}` : null;
}

/** A private catalogue row for a paper a person described: typed, imported, or read from an upload. */
export function ownPaperData(
  record: CitationRecord,
  libraryId: string,
  pending: string | null,
) {
  const title = (record.title ?? '').trim();
  return {
    paper_key: `own:${randomUUID()}`,
    doi: cleanDoi(record.doi),
    arxiv_id: cleanArxivId(record.arxivId),
    pmid: record.pmid,
    title,
    authors: record.authors,
    authors_text: record.authors.join(', '),
    first_author: record.authors.length
      ? familyKey(familyName(record.authors[0]))
      : null,
    sort_title: titleKey(title),
    year: record.year,
    venue: record.venue,
    abstract: record.abstract,
    url: record.url,
    pdf_url: null,
    is_open: Boolean(record.arxivId),
    arxiv_category: record.arxivCategory,
    details: detailsOf(record),
    origin: 'person',
    library_id: libraryId,
    pending_key: pending,
  };
}

/** The text a search key stands for, as the lookup route reads it ("doi:10.1/x" is the DOI, "arxiv:…" the id, "pmid:…" the PubMed id); null for an index's own id, which cannot be looked up. */
export function lookupText(key: string): string | null {
  const [kind, ...rest] = key.split(':');
  const value = rest.join(':');
  if (!value) return null;
  if (kind === 'doi') return value;
  if (kind === 'arxiv') return `arXiv:${value}`;
  if (kind === 'pmid') return `PMID ${value}`;
  return null;
}

/** A search result id as the catalogue keys it: DOIs lowercased, arXiv ids without a version. Null for text that is no paper id at all. */
export function normalizeKey(key: string): string | null {
  const text = key.trim();
  if (!text || text.length > 400) return null;
  const [kind, ...rest] = text.split(':');
  const value = rest.join(':').trim();
  if (!value) return null;
  if (kind === 'doi' || kind === 'arxiv' || kind === 'pmid') {
    const identifier = parseIdentifier(
      kind === 'pmid' ? `PMID ${value}` : value,
    );
    return identifier && identifier.kind === kind
      ? `${identifier.kind}:${identifier.value}`
      : null;
  }
  if (
    /^(openalex|crossref|s2|own)$/.test(kind) &&
    /^[\w./:-]{1,200}$/.test(value)
  )
    return `${kind}:${value}`;
  return null;
}

type CatalogueRow = {
  paper_key: string;
  title: string;
  authors: unknown;
  year: number | null;
  venue: string | null;
  abstract: string | null;
  doi: string | null;
  arxiv_id: string | null;
  arxiv_category: string | null;
  pmid: string | null;
  url: string | null;
  pdf_url: string | null;
  is_open: boolean;
  details: unknown;
  origin: string;
  pending_key: string | null;
  match_error: string | null;
};

export function authorsOf(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((name): name is string => typeof name === 'string')
    : [];
}

export function paperView(row: CatalogueRow): PaperView {
  const details =
    row.details &&
    typeof row.details === 'object' &&
    !Array.isArray(row.details)
      ? (row.details as Record<string, string | number | null>)
      : {};
  return {
    key: row.paper_key,
    title: row.title,
    authors: authorsOf(row.authors),
    year: row.year,
    venue: row.venue,
    abstract: row.abstract,
    doi: row.doi,
    arxiv_id: row.arxiv_id,
    arxiv_category: row.arxiv_category,
    pmid: row.pmid,
    url:
      row.url ??
      (row.doi
        ? `https://doi.org/${row.doi}`
        : row.arxiv_id
          ? `https://arxiv.org/abs/${row.arxiv_id}`
          : null),
    pdf_url:
      row.pdf_url ??
      (row.arxiv_id ? `https://arxiv.org/pdf/${row.arxiv_id}` : null),
    is_open: row.is_open,
    details,
    origin: row.origin === 'person' ? 'person' : 'index',
    matching: row.pending_key !== null,
    match_error: row.match_error,
  };
}

export type ItemRow = {
  id: string;
  library_id: string;
  cite_key: string;
  added_at: Date;
  updated_at: Date;
  note: string | null;
  read_status: string;
  starred: boolean;
  paper: CatalogueRow;
  adder: { id: string; username: string; full_name: string } | null;
  pdf: {
    id: string;
    chat_id: string;
    file_name: string;
    is_active: boolean;
    /** Read when present: a row built without them (a test) counts as in use. */
    deleted_at?: Date | null;
    chat: {
      title: string;
      deleted_at?: Date | null;
      project?: { deleted_at: Date | null } | null;
    };
  } | null;
  folders: { folder_id: string }[];
  tags: { tag_id: string }[];
  /** Set for a paper a Zotero sync brought in; read when present. */
  zotero?: { pdf_name: string | null }[];
};

/** An item as the routes return it. With `readable`, the chats the reader may still read (readableChatIds), a PDF in any other chat is left out, its chat's id and title with it. */
export function itemView(
  row: ItemRow,
  readable?: ReadonlySet<string>,
): ItemView {
  return {
    id: row.id,
    library_id: row.library_id,
    cite_key: row.cite_key,
    paper: paperView(row.paper),
    added_at: row.added_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
    added_by: row.adder,
    note: row.note,
    read_status: (['unread', 'reading', 'read'].includes(row.read_status)
      ? row.read_status
      : 'unread') as ReadStatus,
    starred: row.starred,
    // A PDF in the trash, or in a chat or project in the trash, is gone here (common/access/trash.ts).
    pdf:
      row.pdf &&
      (!readable || readable.has(row.pdf.chat_id)) &&
      row.pdf.is_active &&
      !row.pdf.deleted_at &&
      !row.pdf.chat.deleted_at &&
      !row.pdf.chat.project?.deleted_at
        ? {
            id: row.pdf.id,
            chat_id: row.pdf.chat_id,
            chat_title: row.pdf.chat.title,
            file_name: row.pdf.file_name,
          }
        : null,
    folder_ids: row.folders.map((link) => link.folder_id),
    tag_ids: row.tags.map((link) => link.tag_id),
    zotero: row.zotero?.length ? { pdf: row.zotero[0].pdf_name } : null,
  };
}

/** What a library row reads with, for itemView. */
export const ITEM_INCLUDE = {
  paper: true,
  adder: { select: { id: true, username: true, full_name: true } },
  pdf: {
    select: {
      id: true,
      chat_id: true,
      file_name: true,
      is_active: true,
      deleted_at: true,
      chat: {
        select: {
          title: true,
          deleted_at: true,
          project: { select: { deleted_at: true } },
        },
      },
    },
  },
  folders: { select: { folder_id: true } },
  tags: { select: { tag_id: true } },
  zotero: { where: { kind: 'item' }, select: { pdf_name: true }, take: 1 },
} as const;

/** A saved paper as the exporters write it, under its library's citation key; the tags go out as keywords. */
export function recordOfItem(
  item: { cite_key: string; note: string | null; paper: CatalogueRow },
  tagNames: string[],
): CitationRecord {
  const paper = item.paper;
  const details = paperView(paper).details;
  const record = emptyRecord();
  const type =
    typeof details.type === 'string' &&
    (WORK_TYPES as readonly string[]).includes(details.type)
      ? (details.type as WorkType)
      : null;
  const venue =
    paper.venue && !/^arxiv\b/i.test(paper.venue) ? paper.venue : null;
  record.type =
    type ?? (venue ? 'article' : paper.arxiv_id ? 'preprint' : 'misc');
  record.key = item.cite_key;
  record.title = paper.title;
  record.authors = authorsOf(paper.authors);
  record.editors =
    typeof details.editors === 'string'
      ? details.editors.split('; ').filter(Boolean)
      : [];
  record.year = paper.year;
  record.month = typeof details.month === 'number' ? details.month : null;
  record.venue = venue;
  const text = (value: unknown) =>
    typeof value === 'string' && value
      ? value
      : typeof value === 'number'
        ? String(value)
        : null;
  record.volume = text(details.volume);
  record.issue = text(details.issue);
  record.pages = text(details.pages);
  record.publisher = text(details.publisher);
  record.edition = text(details.edition);
  record.isbn = text(details.isbn);
  record.issn = text(details.issn);
  record.doi = paper.doi;
  record.arxivId = paper.arxiv_id;
  record.arxivCategory = paper.arxiv_category;
  record.pmid = paper.pmid;
  record.url = paper.url;
  record.abstract = paper.abstract;
  record.note = item.note;
  record.keywords = tagNames;
  return record;
}
