/** The library's limits, its vocabulary, and the shapes its routes answer with. */

/** The design system's ten hues, the colors a tag can take. */
export const TAG_COLORS = [
  'grey',
  'red',
  'orange',
  'amber',
  'green',
  'teal',
  'blue',
  'indigo',
  'purple',
  'pink',
] as const;
export type TagColor = (typeof TAG_COLORS)[number];

export const READ_STATUSES = ['unread', 'reading', 'read'] as const;
export type ReadStatus = (typeof READ_STATUSES)[number];

export const ITEM_SORTS = ['added', 'year', 'title', 'author'] as const;
export type ItemSort = (typeof ITEM_SORTS)[number];

/** What the server can hold and read for anyone. The pricing table sets no library size, so these are technical ceilings, the same on every plan. */
export const LIBRARY_LIMITS = {
  /** Papers in one library (a person's own, or a project's). */
  items: 10_000,
  folders: 500,
  tags: 300,
  /** Folders inside folders, counting the top one as 1. */
  folder_depth: 8,
  note_chars: 20_000,
  /** One import: the file's size in characters, and the entries read from it. */
  import_chars: 2_000_000,
  import_entries: 2_000,
  /** Papers in one bulk action or one "is it saved" question. */
  bulk: 500,
  saved_check: 100,
  per_page: 100,
} as const;

export interface PaperView {
  key: string;
  title: string;
  authors: string[];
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
  /** Citation details beyond search: { type, volume, issue, pages, publisher, edition, isbn, issn, month }. */
  details: Record<string, string | number | null>;
  /** index: details from the scholarly indexes; person: described by someone in this library, so its details can be edited. */
  origin: 'index' | 'person';
  /** An import named an identifier the server is still matching with the indexes. */
  matching: boolean;
  /** Why matching stopped, when it did. */
  match_error: string | null;
}

export interface ItemView {
  id: string;
  library_id: string;
  cite_key: string;
  paper: PaperView;
  added_at: string;
  updated_at: string;
  added_by: { id: string; username: string; full_name: string } | null;
  note: string | null;
  read_status: ReadStatus;
  starred: boolean;
  /** A PDF of this paper in a chat the library's readers can open, for Open in the reader. */
  pdf: {
    id: string;
    chat_id: string;
    chat_title: string;
    file_name: string;
  } | null;
  folder_ids: string[];
  tag_ids: string[];
  /** For a paper a Zotero sync brought in: the name of the PDF attached to it there, which Add to chat fetches, or null. */
  zotero: { pdf: string | null } | null;
}

export interface FolderView {
  id: string;
  parent_id: string | null;
  name: string;
  position: number;
  /** Papers directly in this folder. */
  count: number;
  created_at: string;
}

export interface TagView {
  id: string;
  name: string;
  color: TagColor;
  count: number;
  created_at: string;
}

export interface LibraryView {
  id: string;
  kind: 'personal' | 'project';
  project: { id: string; title: string } | null;
  /** The person's role in the project, or "owner" for their own library. */
  role: string;
  can_edit: boolean;
  limits: typeof LIBRARY_LIMITS;
}

export interface OverviewView {
  library: LibraryView;
  counts: {
    all: number;
    unread: number;
    reading: number;
    read: number;
    starred: number;
    with_pdf: number;
    unfiled: number;
    /** Imported papers still being matched with the indexes. */
    matching: number;
  };
  folders: FolderView[];
  tags: TagView[];
}

export interface ImportEntryReport {
  /** Place in the file, from 0. */
  index: number;
  /** Line in the file where the entry starts, for BibTeX and RIS; 0 for CSL JSON. */
  line: number;
  key: string | null;
  title: string | null;
  status: 'saved' | 'duplicate' | 'unreadable' | 'skipped';
  item_id: string | null;
  /** For a duplicate, the paper already in the library; for an unreadable or skipped entry, why. */
  message: string | null;
  /** The entry named a DOI or an arXiv id the server will match with the indexes in the background. */
  matching: boolean;
}

export interface ImportReport {
  format: 'bibtex' | 'ris' | 'csl';
  saved: number;
  duplicates: number;
  unreadable: number;
  skipped: number;
  matching: number;
  entries: ImportEntryReport[];
}
