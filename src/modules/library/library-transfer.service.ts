import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { familyKey, titleKey } from '../papers/identifiers';
import { parseBibtex, type ParsedEntry } from './bibtex';
import { ownPaperData, pendingKeyOf, recordOfItem } from './catalogue';
import { chooseCiteKey, type CitationRecord } from './citation';
import { parseCsl } from './csl';
import type { ExportDto, ImportDto } from './dto/library.dto';
import { EXPORT_FILE, exportRecords } from './export';
import { FOLDER_NOT_FOUND, openLibrary, TAG_NOT_FOUND } from './library-access';
import { LibraryMatchService } from './library-match.service';
import {
  LIBRARY_LIMITS,
  type ImportEntryReport,
  type ImportReport,
} from './library.types';
import { familyName } from './names';
import { looksLikeRis, parseRis } from './ris';

type Known = { itemId: string; title: string };

/**
 * Import and export. An import reads the whole file on the server (BibTeX, RIS, or CSL JSON, at most 2 MB and 2,000 entries), reports every entry (saved, already in the library, or unreadable and why), and writes what it saved in one transaction. Nothing is fetched while the request runs: an entry whose DOI or arXiv id the catalogue already knows is linked to that row, and the rest are saved with the file's details and matched with the indexes in the background (library-match.service.ts). An export writes a selection, a folder (with its subfolders when asked), or the whole library under the library's citation keys.
 */
@Injectable()
export class LibraryTransferService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly matcher: LibraryMatchService,
  ) {}

  async import(userId: string, dto: ImportDto): Promise<ImportReport> {
    const access = await openLibrary(this.prisma, userId, dto.project, 'write');
    if (
      dto.folder_id &&
      !(await this.prisma.libraryFolder.findFirst({
        where: { id: dto.folder_id, library_id: access.libraryId },
        select: { id: true },
      }))
    )
      throw new NotFoundException(FOLDER_NOT_FOUND);
    if (
      dto.tag_id &&
      !(await this.prisma.libraryTag.findFirst({
        where: { id: dto.tag_id, library_id: access.libraryId },
        select: { id: true },
      }))
    )
      throw new NotFoundException(TAG_NOT_FOUND);

    const { format, entries } = readFile(dto.text, dto.format ?? 'auto');
    if (!entries.length) {
      throw new BadRequestException(
        format === 'csl'
          ? 'The file has no items. A CSL JSON file is a list of items with titles.'
          : 'No entries were found in the file. Check that it is a BibTeX (.bib), RIS (.ris), or CSL JSON file.',
      );
    }

    const existing = await this.prisma.libraryItem.findMany({
      where: { library_id: access.libraryId },
      select: {
        id: true,
        cite_key: true,
        paper: {
          select: {
            title: true,
            doi: true,
            arxiv_id: true,
            sort_title: true,
            year: true,
            first_author: true,
          },
        },
      },
    });
    const byDoi = new Map<string, Known>();
    const byArxiv = new Map<string, Known>();
    const byTitle = new Map<string, Known>();
    const remember = (
      known: Known,
      doi: string | null,
      arxiv: string | null,
      title: string,
      year: number | null,
      first: string | null,
    ) => {
      if (doi) byDoi.set(doi.toLowerCase(), known);
      if (arxiv) byArxiv.set(arxiv, known);
      if (title) byTitle.set(`${title}|${year ?? ''}|${first ?? ''}`, known);
    };
    for (const row of existing)
      remember(
        { itemId: row.id, title: row.paper.title },
        row.paper.doi,
        row.paper.arxiv_id,
        row.paper.sort_title,
        row.paper.year,
        row.paper.first_author,
      );
    const taken = new Set(existing.map((row) => row.cite_key.toLowerCase()));
    let room = LIBRARY_LIMITS.items - existing.length;

    // The catalogue rows the file's identifiers already have, read once.
    const wanted = entries
      .flatMap((entry) => (entry.ok ? [pendingKeyOf(entry.record)] : []))
      .filter((key): key is string => Boolean(key));
    const catalogue = new Map(
      (
        await this.prisma.catalogPaper.findMany({
          where: { paper_key: { in: [...new Set(wanted)] }, origin: 'index' },
          select: { id: true, paper_key: true },
        })
      ).map((row) => [row.paper_key, row.id]),
    );

    const papers: ReturnType<typeof ownPaperData>[] = [];
    const paperIds: string[] = [];
    const items: {
      id: string;
      library_id: string;
      paper_id: string;
      added_by: string;
      cite_key: string;
      note: string | null;
    }[] = [];
    const reports: ImportEntryReport[] = [];
    for (const [place, entry] of entries.entries()) {
      if (!entry.ok) {
        reports.push({
          index: entry.index,
          line: entry.line,
          key: entry.key,
          title: entry.title,
          status: 'unreadable',
          item_id: null,
          message: entry.reason,
          matching: false,
        });
        continue;
      }
      const record = entry.record;
      const base = {
        index: entry.index,
        line: entry.line,
        key: record.key,
        title: record.title,
      };
      if (place >= LIBRARY_LIMITS.import_entries) {
        reports.push({
          ...base,
          status: 'skipped',
          item_id: null,
          message: `Only the first ${LIBRARY_LIMITS.import_entries.toLocaleString('en-US')} entries of a file are imported. Import the rest as another file.`,
          matching: false,
        });
        continue;
      }
      const doi = record.doi?.toLowerCase() ?? null;
      const titleMatch = `${titleKey(record.title ?? '')}|${record.year ?? ''}|${record.authors.length ? (familyKey(familyName(record.authors[0])) ?? '') : ''}`;
      const twin =
        (doi && byDoi.get(doi)) ||
        (record.arxivId && byArxiv.get(record.arxivId)) ||
        byTitle.get(titleMatch);
      if (twin) {
        reports.push({
          ...base,
          status: 'duplicate',
          item_id: twin.itemId || null,
          message: twin.itemId
            ? `Already in the library as “${twin.title}”.`
            : `The file has this paper twice; the first one is imported.`,
          matching: false,
        });
        continue;
      }
      if (room <= 0) {
        reports.push({
          ...base,
          status: 'skipped',
          item_id: null,
          message: `The library is full: it holds at most ${LIBRARY_LIMITS.items.toLocaleString('en-US')} papers.`,
          matching: false,
        });
        continue;
      }
      room -= 1;
      const pending = pendingKeyOf(record);
      let paperId = pending ? catalogue.get(pending) : undefined;
      if (!paperId) {
        const data = ownPaperData(record, access.libraryId, pending);
        paperId = randomUUID();
        papers.push(data);
        paperIds.push(paperId);
      }
      const itemId = randomUUID();
      const cite_key = chooseCiteKey(record, taken);
      items.push({
        id: itemId,
        library_id: access.libraryId,
        paper_id: paperId,
        added_by: userId,
        cite_key,
        note: record.note?.slice(0, LIBRARY_LIMITS.note_chars) ?? null,
      });
      // Later entries in the same file are checked against this one.
      remember(
        { itemId: '', title: record.title ?? '' },
        record.doi,
        record.arxivId,
        titleKey(record.title ?? ''),
        record.year,
        record.authors.length ? familyKey(familyName(record.authors[0])) : null,
      );
      const matching = Boolean(pending && !catalogue.has(pending));
      reports.push({
        ...base,
        status: 'saved',
        item_id: itemId,
        message: null,
        matching,
      });
    }

    await this.prisma.$transaction(
      async (tx) => {
        if (papers.length)
          await tx.catalogPaper.createMany({
            data: papers.map((data, index) => ({
              ...data,
              id: paperIds[index],
              authors: data.authors,
              details: data.details,
            })),
          });
        if (items.length) await tx.libraryItem.createMany({ data: items });
        if (dto.folder_id && items.length)
          await tx.libraryFolderItem.createMany({
            data: items.map((item) => ({
              folder_id: dto.folder_id!,
              item_id: item.id,
            })),
            skipDuplicates: true,
          });
        if (dto.tag_id && items.length)
          await tx.libraryItemTag.createMany({
            data: items.map((item) => ({
              tag_id: dto.tag_id!,
              item_id: item.id,
            })),
            skipDuplicates: true,
          });
      },
      { timeout: 60_000 },
    );

    const matching = reports.filter((report) => report.matching).length;
    if (matching) this.matcher.kick();
    return {
      format,
      saved: reports.filter((report) => report.status === 'saved').length,
      duplicates: reports.filter((report) => report.status === 'duplicate')
        .length,
      unreadable: reports.filter((report) => report.status === 'unreadable')
        .length,
      skipped: reports.filter((report) => report.status === 'skipped').length,
      matching,
      entries: reports,
    };
  }

  async export(userId: string, dto: ExportDto) {
    const access = await openLibrary(this.prisma, userId, dto.project, 'read');
    let where: {
      library_id: string;
      id?: { in: string[] };
      folders?: { some: { folder_id: { in: string[] } } };
    } = { library_id: access.libraryId };
    let name = access.projectId ? 'project-library' : 'library';
    if (dto.item_ids?.length) {
      const ids = [...new Set(dto.item_ids)];
      const found = await this.prisma.libraryItem.count({
        where: { library_id: access.libraryId, id: { in: ids } },
      });
      if (found !== ids.length)
        throw new NotFoundException(
          'Some of those papers are not in this library. Reload the page and choose again.',
        );
      where = { ...where, id: { in: ids } };
      name = ids.length === 1 ? 'paper' : 'selection';
    } else if (dto.folder_id) {
      const folders = await this.prisma.libraryFolder.findMany({
        where: { library_id: access.libraryId },
        select: { id: true, parent_id: true, name: true },
      });
      const folder = folders.find((row) => row.id === dto.folder_id);
      if (!folder) throw new NotFoundException(FOLDER_NOT_FOUND);
      const chosen = new Set([folder.id]);
      if (dto.subfolders) {
        let grew = true;
        while (grew) {
          grew = false;
          for (const row of folders)
            if (
              row.parent_id &&
              chosen.has(row.parent_id) &&
              !chosen.has(row.id)
            ) {
              chosen.add(row.id);
              grew = true;
            }
        }
      }
      where = {
        ...where,
        folders: { some: { folder_id: { in: [...chosen] } } },
      };
      name = slug(folder.name) || 'folder';
    }
    const rows = await this.prisma.libraryItem.findMany({
      where,
      orderBy: [{ cite_key: 'asc' }],
      select: {
        cite_key: true,
        note: true,
        paper: true,
        tags: { select: { tag: { select: { name: true } } } },
      },
      take: LIBRARY_LIMITS.items,
    });
    const records: CitationRecord[] = rows.map((row) =>
      recordOfItem(
        row,
        row.tags
          .map((link) => link.tag.name)
          .sort((a, b) => a.localeCompare(b)),
      ),
    );
    const content = exportRecords(dto.format, records, {
      abstract: dto.abstracts,
      note: dto.notes,
    });
    const file = EXPORT_FILE[dto.format];
    return {
      format: dto.format,
      file_name: `${name}.${file.extension}`,
      content_type: file.type,
      count: records.length,
      content,
    };
  }
}

/** Reads the file in the format asked for, or the one it looks like. */
export function readFile(
  text: string,
  format: 'bibtex' | 'ris' | 'csl' | 'auto',
): { format: 'bibtex' | 'ris' | 'csl'; entries: ParsedEntry[] } {
  if (
    format === 'csl' ||
    (format === 'auto' && /^\s*[[{]/.test(text.replace(/^\uFEFF/, '')))
  ) {
    const entries = parseCsl(text);
    if (entries) return { format: 'csl', entries };
    if (format === 'csl')
      throw new BadRequestException(
        'The file is not valid JSON, so it cannot be read as CSL JSON.',
      );
  }
  if (format === 'ris' || (format === 'auto' && looksLikeRis(text)))
    return { format: 'ris', entries: parseRis(text) };
  return { format: 'bibtex', entries: parseBibtex(text) };
}

function slug(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}
