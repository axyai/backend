/**
 * The filters and sorts of a library's list as Prisma arguments. Pure, so each rule is tested without a database.
 */
import type { Prisma } from '../../../generated/prisma/client';
import type { ItemSort, ReadStatus } from './library.types';
import { LIVE_PDF_ANYWHERE } from '../../common/access/trash';

export interface ItemFilters {
  /** A folder's id, or "none" for papers in no folder. */
  folder?: string;
  /** With `folder`, the folders whose papers count (the folder and its subfolders); without it, the folder alone. */
  folders?: string[];
  /** Papers with every one of these tags. */
  tags?: string[];
  status?: ReadStatus;
  starred?: boolean;
  year_from?: number;
  year_to?: number;
  /** Papers whose PDF is in a chat (true), or is not (false). */
  has_pdf?: boolean;
  /** Imported papers still being matched with the indexes. */
  matching?: boolean;
  /** Words, each of which must appear in the title, the authors, the abstract, the venue, the person's note, the citation key, or an identifier. */
  q?: string;
}

const insensitive = (value: string) => ({
  contains: value,
  mode: 'insensitive' as const,
});

/** At most eight words are searched, each at most 100 characters; quotes are not syntax. */
export function searchWords(q: string | undefined): string[] {
  return (q ?? '')
    .replace(/["“”]/g, ' ')
    .split(/\s+/)
    .map((word) => word.trim().slice(0, 100))
    .filter(Boolean)
    .slice(0, 8);
}

/** A folder and every folder inside it, at any depth, from the library's folders as (id, parent) rows; a folder that is not among them is itself alone. */
export function folderAndBelow(
  folderId: string,
  rows: Array<{ id: string; parent_id: string | null }>,
): string[] {
  const found = new Set([folderId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const row of rows)
      if (row.parent_id && found.has(row.parent_id) && !found.has(row.id)) {
        found.add(row.id);
        grew = true;
      }
  }
  return [...found];
}

export function itemWhere(
  libraryId: string,
  filters: ItemFilters,
): Prisma.LibraryItemWhereInput {
  const and: Prisma.LibraryItemWhereInput[] = [];
  if (filters.folder === 'none') and.push({ folders: { none: {} } });
  else if (filters.folders?.length)
    and.push({ folders: { some: { folder_id: { in: filters.folders } } } });
  else if (filters.folder)
    and.push({ folders: { some: { folder_id: filters.folder } } });
  for (const tag of filters.tags ?? [])
    and.push({ tags: { some: { tag_id: tag } } });
  if (filters.status) and.push({ read_status: filters.status });
  if (filters.starred !== undefined) and.push({ starred: filters.starred });
  if (filters.year_from !== undefined || filters.year_to !== undefined)
    and.push({
      paper: {
        year: {
          ...(filters.year_from !== undefined
            ? { gte: filters.year_from }
            : {}),
          ...(filters.year_to !== undefined ? { lte: filters.year_to } : {}),
        },
      },
    });
  // A PDF in the trash, or in a chat or project in the trash, counts as none (common/access/trash.ts).
  if (filters.has_pdf === true) and.push({ pdf: { is: LIVE_PDF_ANYWHERE } });
  if (filters.has_pdf === false)
    and.push({
      OR: [{ pdf_id: null }, { NOT: { pdf: { is: LIVE_PDF_ANYWHERE } } }],
    });
  if (filters.matching === true)
    and.push({ paper: { pending_key: { not: null } } });
  for (const word of searchWords(filters.q)) {
    and.push({
      OR: [
        { paper: { title: insensitive(word) } },
        { paper: { authors_text: insensitive(word) } },
        { paper: { abstract: insensitive(word) } },
        { paper: { venue: insensitive(word) } },
        { paper: { doi: insensitive(word) } },
        { paper: { arxiv_id: insensitive(word) } },
        { note: insensitive(word) },
        { cite_key: insensitive(word) },
      ],
    });
  }
  return and.length
    ? { library_id: libraryId, AND: and }
    : { library_id: libraryId };
}

/** The order of the list. Added is newest first by default, year newest first, title and first author A to Z; unknown years and authors go last either way; ties fall back to the newest added, then the id, so pages never repeat or skip a paper. */
export function itemOrder(
  sort: ItemSort = 'added',
  order?: 'asc' | 'desc',
): Prisma.LibraryItemOrderByWithRelationInput[] {
  const tail: Prisma.LibraryItemOrderByWithRelationInput[] = [
    { added_at: 'desc' },
    { id: 'asc' },
  ];
  switch (sort) {
    case 'year':
      return [
        { paper: { year: { sort: order ?? 'desc', nulls: 'last' } } },
        { paper: { sort_title: 'asc' } },
        ...tail,
      ];
    case 'title':
      return [{ paper: { sort_title: order ?? 'asc' } }, ...tail];
    case 'author':
      return [
        { paper: { first_author: { sort: order ?? 'asc', nulls: 'last' } } },
        { paper: { year: { sort: 'asc', nulls: 'last' } } },
        ...tail,
      ];
    default:
      return [{ added_at: order ?? 'desc' }, { id: 'asc' }];
  }
}
