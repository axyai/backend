import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '../../../generated/prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  assertPdfAccess,
  readableChatIds,
} from '../../common/access/chat-access';
import {
  LIVE_CHAT,
  LIVE_PDF_ANYWHERE,
  LIVE_PROJECT,
} from '../../common/access/trash';
import {
  cleanArxivId,
  cleanDoi,
  familyKey,
  titleKey,
} from '../papers/identifiers';
import type { Paper } from '../papers/paper.types';
import { PapersService } from '../papers/papers.service';
import { baseCiteKey, emptyRecord, uniqueCiteKey } from './citation';
import {
  authorsOf,
  catalogueData,
  ITEM_INCLUDE,
  itemView,
  lookupText,
  normalizeKey,
  ownPaperData,
  pendingKeyOf,
  type ItemRow,
} from './catalogue';
import type {
  BulkDto,
  CreateFolderDto,
  CreateTagDto,
  ListItemsDto,
  SaveOwnDto,
  UpdateFolderDto,
  UpdateItemDto,
  UpdatePaperDto,
  UpdateTagDto,
} from './dto/library.dto';
import {
  accessToLibrary,
  FOLDER_NOT_FOUND,
  ITEM_NOT_FOUND,
  openLibrary,
  READ_ONLY,
  TAG_NOT_FOUND,
  type LibraryAccess,
  type LibraryAction,
} from './library-access';
import { LibraryMatchService } from './library-match.service';
import { folderAndBelow, itemOrder, itemWhere } from './library-query';
import {
  LIBRARY_LIMITS,
  type FolderView,
  type ItemView,
  type LibraryView,
  type OverviewView,
  type TagColor,
  type TagView,
} from './library.types';
import { familyName } from './names';

const DEFAULT_PER_PAGE = 50;

/**
 * A person's saved papers, a project's shared ones, and how they are organised. Saving trusts no paper details from the browser: a paper is saved by the id search gave it, and its catalogue row is written from what this server fetched (a search or lookup it answered in the last two hours, else a lookup now). A paper the indexes do not know is kept as a private row of the library that saved it.
 */
@Injectable()
export class LibraryService {
  private readonly logger = new Logger(LibraryService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly papers: PapersService,
    private readonly matcher: LibraryMatchService,
  ) {}

  // ----- Libraries -----

  /** The person's own library and those of the projects they are in, with how many papers each holds. */
  async libraries(userId: string) {
    const own = await openLibrary(this.prisma, userId, null, 'read');
    const projects = await this.prisma.project.findMany({
      where: {
        ...LIVE_PROJECT,
        OR: [
          { created_by: userId },
          { members: { some: { user_id: userId, status: 'active' } } },
        ],
      },
      select: {
        id: true,
        title: true,
        created_by: true,
        members: {
          where: { user_id: userId, status: 'active' },
          select: { role: true },
        },
        library: { select: { id: true, _count: { select: { items: true } } } },
      },
      orderBy: { last_activity_at: 'desc' },
    });
    const ownCount = await this.prisma.libraryItem.count({
      where: { library_id: own.libraryId },
    });
    return {
      libraries: [
        {
          id: own.libraryId,
          kind: 'personal' as const,
          project: null,
          role: 'owner',
          can_edit: true,
          count: ownCount,
        },
        ...projects.map((project) => {
          const role =
            project.created_by === userId
              ? 'owner'
              : (project.members[0]?.role ?? 'viewer');
          return {
            id: project.library?.id ?? null,
            kind: 'project' as const,
            project: { id: project.id, title: project.title },
            role,
            can_edit: ['owner', 'admin', 'editor'].includes(role),
            count: project.library?._count.items ?? 0,
          };
        }),
      ],
    };
  }

  /** The library's folders and tags with their counts, and the counts the sidebar shows. Links PDFs brought into chats since the last visit first. */
  async overview(userId: string, projectId?: string): Promise<OverviewView> {
    const access = await openLibrary(this.prisma, userId, projectId, 'read');
    await this.linkPdfs(access, userId).catch((error: unknown) =>
      this.logger.warn(
        `Linking PDFs failed: ${error instanceof Error ? error.message : 'unknown error'}`,
      ),
    );
    const id = access.libraryId;
    const [
      all,
      statuses,
      starred,
      withPdf,
      unfiled,
      matching,
      folders,
      tags,
      project,
    ] = await Promise.all([
      this.prisma.libraryItem.count({ where: { library_id: id } }),
      this.prisma.libraryItem.groupBy({
        by: ['read_status'],
        where: { library_id: id },
        _count: { _all: true },
      }),
      this.prisma.libraryItem.count({
        where: { library_id: id, starred: true },
      }),
      this.prisma.libraryItem.count({
        where: { library_id: id, pdf: { is: LIVE_PDF_ANYWHERE } },
      }),
      this.prisma.libraryItem.count({
        where: { library_id: id, folders: { none: {} } },
      }),
      this.prisma.libraryItem.count({
        where: { library_id: id, paper: { pending_key: { not: null } } },
      }),
      this.prisma.libraryFolder.findMany({
        where: { library_id: id },
        orderBy: [{ position: 'asc' }, { created_at: 'asc' }],
        include: { _count: { select: { items: true } } },
      }),
      this.prisma.libraryTag.findMany({
        where: { library_id: id },
        orderBy: { name_key: 'asc' },
        include: { _count: { select: { items: true } } },
      }),
      access.projectId
        ? this.prisma.project.findUnique({
            where: { id: access.projectId },
            select: { id: true, title: true },
          })
        : null,
    ]);
    const status = (name: string) =>
      statuses.find((row) => row.read_status === name)?._count._all ?? 0;
    return {
      library: this.libraryView(access, project),
      counts: {
        all,
        unread: status('unread'),
        reading: status('reading'),
        read: status('read'),
        starred,
        with_pdf: withPdf,
        unfiled,
        matching,
      },
      folders: folders.map((folder) =>
        this.folderView(folder, folder._count.items),
      ),
      tags: tags.map((tag) => this.tagView(tag, tag._count.items)),
    };
  }

  private libraryView(
    access: LibraryAccess,
    project: { id: string; title: string } | null,
  ): LibraryView {
    return {
      id: access.libraryId,
      kind: access.projectId ? 'project' : 'personal',
      project,
      role: access.role,
      can_edit: access.canEdit,
      limits: LIBRARY_LIMITS,
    };
  }

  // ----- Items -----

  async list(userId: string, dto: ListItemsDto) {
    const access = await openLibrary(this.prisma, userId, dto.project, 'read');
    const page = dto.page ?? 1;
    const perPage = dto.per_page ?? DEFAULT_PER_PAGE;
    const folders =
      dto.subfolders && dto.folder && dto.folder !== 'none'
        ? folderAndBelow(
            dto.folder,
            await this.prisma.libraryFolder.findMany({
              where: { library_id: access.libraryId },
              select: { id: true, parent_id: true },
            }),
          )
        : undefined;
    const where = itemWhere(access.libraryId, {
      folder: dto.folder,
      folders,
      tags: dto.tags,
      status: dto.status,
      starred: dto.starred,
      year_from: dto.year_from,
      year_to: dto.year_to,
      has_pdf: dto.has_pdf,
      matching: dto.matching,
      q: dto.q,
    });
    const [total, rows] = await Promise.all([
      this.prisma.libraryItem.count({ where }),
      this.prisma.libraryItem.findMany({
        where,
        orderBy: itemOrder(dto.sort, dto.order),
        skip: (page - 1) * perPage,
        take: perPage,
        include: ITEM_INCLUDE,
      }),
    ]);
    return {
      items: await this.views(userId, rows),
      page,
      per_page: perPage,
      total,
      has_more: page * perPage < total,
    };
  }

  async get(userId: string, itemId: string): Promise<ItemView> {
    const { row } = await this.loadItem(userId, itemId, 'read');
    return (await this.views(userId, [row]))[0];
  }

  /** Saves a paper by the id search gave it. Answers the item and whether it was new; saving one already in the library answers the one there. */
  async save(
    userId: string,
    paperId: string,
    projectId?: string,
  ): Promise<{ item: ItemView; created: boolean }> {
    const key = normalizeKey(paperId);
    if (!key || key.startsWith('own:')) {
      throw new NotFoundException(
        'That is not the id of a paper from search. Search for the paper, then save it from the results.',
      );
    }
    const access = await openLibrary(this.prisma, userId, projectId, 'write');
    const present = await this.findByKey(access.libraryId, key);
    if (present)
      return { item: await this.view(present, userId), created: false };
    const paper = await this.resolveCatalogue(key);
    const again = await this.findExisting(access.libraryId, paper);
    if (again) return { item: await this.view(again, userId), created: false };
    const item = await this.createItem(access, userId, paper, {});
    await this.linkPdfs(access, userId, [item.id]).catch(() => undefined);
    return { item: await this.view(item.id, userId), created: true };
  }

  /** The catalogue row for a search id, written only from what this server fetched. */
  private async resolveCatalogue(key: string) {
    const served = this.papers.servedPaper(key);
    if (served) return this.upsertCatalogue(served);
    const existing = await this.prisma.catalogPaper.findUnique({
      where: { paper_key: key },
    });
    if (existing && existing.origin === 'index') return existing;
    const text = lookupText(key);
    if (!text) {
      throw new NotFoundException(
        'This paper is no longer in recent search results. Search for it again, then save it.',
      );
    }
    // A lookup asks the indexes now; its refusals (not found, none answering) are the person's sentence.
    const { paper } = await this.papers.lookup(text);
    return this.upsertCatalogue(paper);
  }

  async upsertCatalogue(paper: Paper) {
    const data = catalogueData(paper);
    return this.prisma.catalogPaper.upsert({
      where: { paper_key: data.paper_key },
      create: data,
      update: { ...data, arxiv_category: data.arxiv_category ?? undefined },
    });
  }

  /** A paper a person describes: an upload in a chat (with its PDF linked), or one typed in. With a DOI or arXiv id it is matched with the indexes in the background. */
  async saveOwn(
    userId: string,
    dto: SaveOwnDto,
  ): Promise<{ item: ItemView; created: boolean }> {
    const access = await openLibrary(this.prisma, userId, dto.project, 'write');
    let pdf: {
      id: string;
      doi: string | null;
      arxiv_id: string | null;
    } | null = null;
    if (dto.pdf_id) {
      await assertPdfAccess(this.prisma, userId, dto.pdf_id, 'read');
      pdf = await this.prisma.pDF.findUnique({
        where: { id: dto.pdf_id },
        select: { id: true, doi: true, arxiv_id: true },
      });
    }
    const record = emptyRecord();
    record.title = dto.title;
    record.authors = (dto.authors ?? [])
      .map((name) => name.replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    record.year = dto.year ?? null;
    record.venue = dto.venue ?? null;
    record.abstract = dto.abstract ?? null;
    record.doi = cleanDoi(dto.doi ?? pdf?.doi ?? null);
    record.arxivId = cleanArxivId(dto.arxiv_id ?? pdf?.arxiv_id ?? null);
    if (dto.doi && !record.doi)
      throw new NotFoundException(
        `${dto.doi} is not a DOI. Use one such as 10.1007/BF01464225, or leave it empty.`,
      );
    if (dto.arxiv_id && !record.arxivId)
      throw new NotFoundException(
        `${dto.arxiv_id} is not an arXiv id. Use one such as 2401.01234 or hep-th/9711200, or leave it empty.`,
      );
    record.type = record.venue
      ? 'article'
      : record.arxivId
        ? 'preprint'
        : 'misc';
    const pending = pendingKeyOf(record);
    // A paper the catalogue already knows by its identifier is linked to that row at once.
    const known = pending
      ? await this.prisma.catalogPaper.findUnique({
          where: { paper_key: pending },
        })
      : null;
    if (known && known.origin === 'index') {
      const existing = await this.findExisting(access.libraryId, known);
      if (existing) {
        if (pdf)
          await this.prisma.libraryItem.update({
            where: { id: existing },
            data: { pdf_id: pdf.id },
          });
        return { item: await this.view(existing, userId), created: false };
      }
      const item = await this.createItem(access, userId, known, {
        pdfId: pdf?.id,
      });
      return { item: await this.view(item.id, userId), created: true };
    }
    if (pdf) {
      const linked = await this.prisma.libraryItem.findFirst({
        where: { library_id: access.libraryId, pdf_id: pdf.id },
        select: { id: true },
      });
      if (linked)
        return { item: await this.view(linked.id, userId), created: false };
    }
    const existing = await this.findExisting(access.libraryId, {
      doi: record.doi,
      arxiv_id: record.arxivId,
    });
    if (existing)
      return { item: await this.view(existing, userId), created: false };
    await this.assertRoom(access.libraryId, 1);
    const paper = await this.prisma.catalogPaper.create({
      data: ownPaperData(record, access.libraryId, pending),
    });
    const item = await this.createItem(access, userId, paper, {
      pdfId: pdf?.id,
    });
    if (pending) this.matcher.kick();
    return { item: await this.view(item.id, userId), created: true };
  }

  async update(
    userId: string,
    itemId: string,
    dto: UpdateItemDto,
  ): Promise<ItemView> {
    const { row, access } = await this.loadItem(userId, itemId, 'write');
    const data: Prisma.LibraryItemUpdateInput = {};
    if (dto.note !== undefined)
      data.note = dto.note === null || !dto.note.trim() ? null : dto.note;
    if (dto.read_status !== undefined) data.read_status = dto.read_status;
    if (dto.starred !== undefined) data.starred = dto.starred;
    if (dto.cite_key !== undefined && dto.cite_key !== row.cite_key) {
      const clash = await this.prisma.libraryItem.findFirst({
        where: {
          library_id: access.libraryId,
          cite_key: { equals: dto.cite_key, mode: 'insensitive' },
          id: { not: itemId },
        },
        select: { id: true },
      });
      if (clash)
        throw new ConflictException(
          `Another paper in this library is cited as ${dto.cite_key}. Choose another key.`,
        );
      data.cite_key = dto.cite_key;
    }
    await this.prisma.$transaction(async (tx) => {
      if (Object.keys(data).length)
        await tx.libraryItem.update({ where: { id: itemId }, data });
      if (dto.folder_ids) {
        const folders = await this.ownedFolders(
          tx,
          access.libraryId,
          dto.folder_ids,
        );
        await tx.libraryFolderItem.deleteMany({
          where: { item_id: itemId, folder_id: { notIn: folders } },
        });
        await tx.libraryFolderItem.createMany({
          data: folders.map((folder_id) => ({ folder_id, item_id: itemId })),
          skipDuplicates: true,
        });
      }
      if (dto.tag_ids) {
        const tags = await this.ownedTags(tx, access.libraryId, dto.tag_ids);
        await tx.libraryItemTag.deleteMany({
          where: { item_id: itemId, tag_id: { notIn: tags } },
        });
        await tx.libraryItemTag.createMany({
          data: tags.map((tag_id) => ({ tag_id, item_id: itemId })),
          skipDuplicates: true,
        });
      }
    });
    return this.view(itemId, userId);
  }

  /** Changes the details of a paper someone in this library described. A paper the indexes know keeps the details they gave. */
  async updatePaper(
    userId: string,
    itemId: string,
    dto: UpdatePaperDto,
  ): Promise<ItemView> {
    const { row } = await this.loadItem(userId, itemId, 'write');
    const paper = await this.prisma.catalogPaper.findUnique({
      where: { paper_key: row.paper.paper_key },
    });
    if (
      !paper ||
      paper.origin !== 'person' ||
      paper.library_id !== row.library_id
    ) {
      throw new ForbiddenException(
        'The details of this paper come from the scholarly indexes and cannot be changed here. Your note, tags, and folders are yours to change.',
      );
    }
    const authors = dto.authors
      ?.map((name) => name.replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    await this.prisma.catalogPaper.update({
      where: { id: paper.id },
      data: {
        ...(dto.title !== undefined
          ? { title: dto.title, sort_title: titleKey(dto.title) }
          : {}),
        ...(authors
          ? {
              authors,
              authors_text: authors.join(', '),
              first_author: authors.length
                ? familyKey(familyName(authors[0]))
                : null,
            }
          : {}),
        ...(dto.year !== undefined ? { year: dto.year } : {}),
        ...(dto.venue !== undefined
          ? { venue: dto.venue?.trim() || null }
          : {}),
        ...(dto.abstract !== undefined
          ? { abstract: dto.abstract?.trim() || null }
          : {}),
      },
    });
    return this.view(itemId, userId);
  }

  async remove(userId: string, itemId: string): Promise<void> {
    const { row } = await this.loadItem(userId, itemId, 'write');
    await this.deleteItems([itemId], row.library_id);
  }

  /** Deletes items and the private catalogue rows only they used. */
  private async deleteItems(itemIds: string[], libraryId: string) {
    const items = await this.prisma.libraryItem.findMany({
      where: { id: { in: itemIds }, library_id: libraryId },
      select: {
        id: true,
        paper_id: true,
        paper: { select: { library_id: true } },
      },
    });
    const own = items
      .filter((item) => item.paper.library_id === libraryId)
      .map((item) => item.paper_id);
    await this.prisma.$transaction([
      this.prisma.libraryItem.deleteMany({
        where: {
          id: { in: items.map((item) => item.id) },
          library_id: libraryId,
        },
      }),
      this.prisma.catalogPaper.deleteMany({
        where: { id: { in: own }, library_id: libraryId, items: { none: {} } },
      }),
    ]);
    return items.length;
  }

  async bulk(userId: string, dto: BulkDto): Promise<{ changed: number }> {
    const access = await openLibrary(this.prisma, userId, dto.project, 'write');
    const ids = [...new Set(dto.item_ids)];
    const found = await this.prisma.libraryItem.findMany({
      where: { id: { in: ids }, library_id: access.libraryId },
      select: { id: true },
    });
    if (found.length !== ids.length)
      throw new NotFoundException(
        'Some of those papers are not in this library. Reload the page and choose again.',
      );
    switch (dto.action) {
      case 'add_to_folder': {
        await this.ownedFolders(this.prisma, access.libraryId, [
          dto.folder_id!,
        ]);
        const result = await this.prisma.libraryFolderItem.createMany({
          data: ids.map((item_id) => ({ item_id, folder_id: dto.folder_id! })),
          skipDuplicates: true,
        });
        return { changed: result.count };
      }
      case 'remove_from_folder': {
        await this.ownedFolders(this.prisma, access.libraryId, [
          dto.folder_id!,
        ]);
        const result = await this.prisma.libraryFolderItem.deleteMany({
          where: { folder_id: dto.folder_id!, item_id: { in: ids } },
        });
        return { changed: result.count };
      }
      case 'tag': {
        await this.ownedTags(this.prisma, access.libraryId, [dto.tag_id!]);
        const result = await this.prisma.libraryItemTag.createMany({
          data: ids.map((item_id) => ({ item_id, tag_id: dto.tag_id! })),
          skipDuplicates: true,
        });
        return { changed: result.count };
      }
      case 'untag': {
        await this.ownedTags(this.prisma, access.libraryId, [dto.tag_id!]);
        const result = await this.prisma.libraryItemTag.deleteMany({
          where: { tag_id: dto.tag_id!, item_id: { in: ids } },
        });
        return { changed: result.count };
      }
      case 'set_status': {
        const result = await this.prisma.libraryItem.updateMany({
          where: { id: { in: ids }, library_id: access.libraryId },
          data: { read_status: dto.read_status! },
        });
        return { changed: result.count };
      }
      case 'star':
      case 'unstar': {
        const result = await this.prisma.libraryItem.updateMany({
          where: { id: { in: ids }, library_id: access.libraryId },
          data: { starred: dto.action === 'star' },
        });
        return { changed: result.count };
      }
      case 'remove':
        return { changed: await this.deleteItems(ids, access.libraryId) };
    }
  }

  /** Which of a page of search results are in the library: { saved: { [search id]: item id } }. A result counts as saved when the library has it by the same id, DOI, or arXiv id. */
  async saved(
    userId: string,
    ids: string[],
    projectId?: string,
  ): Promise<{ saved: Record<string, string> }> {
    const access = await openLibrary(this.prisma, userId, projectId, 'read');
    const keys = new Map<string, string>();
    for (const id of ids) {
      const key = normalizeKey(id);
      if (key) keys.set(key, id);
    }
    if (!keys.size) return { saved: {} };
    const dois = [...keys.keys()]
      .filter((key) => key.startsWith('doi:'))
      .map((key) => key.slice(4));
    const arxivs = [...keys.keys()]
      .filter((key) => key.startsWith('arxiv:'))
      .map((key) => key.slice(6));
    const rows = await this.prisma.libraryItem.findMany({
      where: {
        library_id: access.libraryId,
        paper: {
          OR: [
            { paper_key: { in: [...keys.keys()] } },
            ...(dois.length
              ? [{ doi: { in: dois, mode: 'insensitive' as const } }]
              : []),
            ...(arxivs.length ? [{ arxiv_id: { in: arxivs } }] : []),
          ],
        },
      },
      select: {
        id: true,
        paper: { select: { paper_key: true, doi: true, arxiv_id: true } },
      },
    });
    const saved: Record<string, string> = {};
    for (const row of rows) {
      const candidates = [
        row.paper.paper_key,
        row.paper.doi ? `doi:${row.paper.doi.toLowerCase()}` : null,
        row.paper.arxiv_id ? `arxiv:${row.paper.arxiv_id}` : null,
      ];
      for (const candidate of candidates) {
        const original = candidate ? keys.get(candidate) : undefined;
        if (original) saved[original] = row.id;
      }
    }
    return { saved };
  }

  /** For the reader: whether a chat's PDF is in the person's library (or the project's, for a project chat), and the details to save it with. */
  async forPdf(userId: string, pdfId: string) {
    await assertPdfAccess(this.prisma, userId, pdfId, 'read');
    const pdf = await this.prisma.pDF.findUnique({
      where: { id: pdfId },
      select: {
        id: true,
        doi: true,
        arxiv_id: true,
        file_name: true,
        sections: true,
        chat: { select: { project_id: true } },
      },
    });
    if (!pdf)
      throw new NotFoundException(
        'That PDF does not exist, or you do not have access to it.',
      );
    const access = await openLibrary(this.prisma, userId, null, 'read');
    const doi = cleanDoi(pdf.doi);
    const arxiv = cleanArxivId(pdf.arxiv_id);
    const match = await this.prisma.libraryItem.findFirst({
      where: {
        library_id: access.libraryId,
        OR: [
          { pdf_id: pdf.id },
          ...(doi
            ? [
                {
                  paper: { doi: { equals: doi, mode: 'insensitive' as const } },
                },
              ]
            : []),
          ...(arxiv ? [{ paper: { arxiv_id: arxiv } }] : []),
        ],
      },
      select: { id: true, pdf_id: true },
    });
    if (match && !match.pdf_id)
      await this.prisma.libraryItem.update({
        where: { id: match.id },
        data: { pdf_id: pdf.id },
      });
    return {
      item: match ? await this.view(match.id, userId) : null,
      /** The id to save it by when it came from arXiv or a DOI; otherwise the person describes it. */
      paper_id: doi
        ? `doi:${doi.toLowerCase()}`
        : arxiv
          ? `arxiv:${arxiv}`
          : null,
      suggestion: pdfSuggestion(pdf.file_name, pdf.sections),
    };
  }

  // ----- Folders -----

  async createFolder(
    userId: string,
    dto: CreateFolderDto,
  ): Promise<FolderView> {
    const access = await openLibrary(this.prisma, userId, dto.project, 'write');
    const count = await this.prisma.libraryFolder.count({
      where: { library_id: access.libraryId },
    });
    if (count >= LIBRARY_LIMITS.folders)
      throw new ConflictException(
        `A library holds at most ${LIBRARY_LIMITS.folders} folders. Delete or merge some first.`,
      );
    const parentId = dto.parent_id ?? null;
    if (parentId) {
      await this.ownedFolders(this.prisma, access.libraryId, [parentId]);
      if ((await this.depthOf(parentId)) + 1 > LIBRARY_LIMITS.folder_depth)
        throw new ConflictException(
          `Folders can be nested at most ${LIBRARY_LIMITS.folder_depth} deep.`,
        );
    }
    await this.assertFolderNameFree(access.libraryId, parentId, dto.name);
    const position = await this.prisma.libraryFolder.count({
      where: { library_id: access.libraryId, parent_id: parentId },
    });
    const folder = await this.prisma.libraryFolder.create({
      data: {
        library_id: access.libraryId,
        parent_id: parentId,
        name: dto.name,
        position,
      },
    });
    return this.folderView(folder, 0);
  }

  async updateFolder(
    userId: string,
    folderId: string,
    dto: UpdateFolderDto,
  ): Promise<FolderView> {
    const { folder, access } = await this.loadFolder(userId, folderId, 'write');
    const parentId =
      dto.parent_id === undefined ? folder.parent_id : dto.parent_id;
    if (parentId !== folder.parent_id) {
      if (parentId) {
        await this.ownedFolders(this.prisma, access.libraryId, [parentId]);
        // A folder cannot go inside itself or anything inside it.
        let cursor: string | null = parentId;
        while (cursor) {
          if (cursor === folderId)
            throw new ConflictException(
              'A folder cannot be moved into itself or a folder inside it.',
            );
          const parent: { parent_id: string | null } | null =
            await this.prisma.libraryFolder.findUnique({
              where: { id: cursor },
              select: { parent_id: true },
            });
          cursor = parent?.parent_id ?? null;
        }
        if (
          (await this.depthOf(parentId)) + (await this.heightOf(folderId)) >
          LIBRARY_LIMITS.folder_depth
        )
          throw new ConflictException(
            `Folders can be nested at most ${LIBRARY_LIMITS.folder_depth} deep.`,
          );
      }
    }
    const name = dto.name ?? folder.name;
    if (
      name.toLowerCase() !== folder.name.toLowerCase() ||
      parentId !== folder.parent_id
    )
      await this.assertFolderNameFree(
        access.libraryId,
        parentId,
        name,
        folderId,
      );
    await this.prisma.$transaction(async (tx) => {
      const siblings = await tx.libraryFolder.findMany({
        where: {
          library_id: access.libraryId,
          parent_id: parentId,
          id: { not: folderId },
        },
        orderBy: [{ position: 'asc' }, { created_at: 'asc' }],
        select: { id: true },
      });
      const place = Math.min(
        dto.position ??
          (parentId === folder.parent_id ? folder.position : siblings.length),
        siblings.length,
      );
      const order = [...siblings.map((sibling) => sibling.id)];
      order.splice(place, 0, folderId);
      await tx.libraryFolder.update({
        where: { id: folderId },
        data: { name, parent_id: parentId, position: place },
      });
      for (const [index, id] of order.entries())
        if (id !== folderId)
          await tx.libraryFolder.update({
            where: { id },
            data: { position: index },
          });
      // The folder it left closes its gap.
      if (parentId !== folder.parent_id) {
        const left = await tx.libraryFolder.findMany({
          where: { library_id: access.libraryId, parent_id: folder.parent_id },
          orderBy: [{ position: 'asc' }, { created_at: 'asc' }],
          select: { id: true },
        });
        for (const [index, row] of left.entries())
          await tx.libraryFolder.update({
            where: { id: row.id },
            data: { position: index },
          });
      }
    });
    const updated = await this.prisma.libraryFolder.findUniqueOrThrow({
      where: { id: folderId },
      include: { _count: { select: { items: true } } },
    });
    return this.folderView(updated, updated._count.items);
  }

  /** Deletes a folder and the folders inside it. The papers in them stay in the library (and in any other folder they are in). */
  async deleteFolder(
    userId: string,
    folderId: string,
  ): Promise<{ deleted_folders: number }> {
    const { folder, access } = await this.loadFolder(userId, folderId, 'write');
    const all = await this.prisma.libraryFolder.findMany({
      where: { library_id: access.libraryId },
      select: { id: true, parent_id: true },
    });
    const doomed = new Set([folderId]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const row of all)
        if (row.parent_id && doomed.has(row.parent_id) && !doomed.has(row.id)) {
          doomed.add(row.id);
          grew = true;
        }
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.libraryFolder.deleteMany({
        where: { id: { in: [...doomed] }, library_id: access.libraryId },
      });
      const left = await tx.libraryFolder.findMany({
        where: { library_id: access.libraryId, parent_id: folder.parent_id },
        orderBy: [{ position: 'asc' }, { created_at: 'asc' }],
        select: { id: true },
      });
      for (const [index, row] of left.entries())
        await tx.libraryFolder.update({
          where: { id: row.id },
          data: { position: index },
        });
    });
    return { deleted_folders: doomed.size };
  }

  private async depthOf(folderId: string): Promise<number> {
    let depth = 0;
    let cursor: string | null = folderId;
    while (cursor && depth <= LIBRARY_LIMITS.folder_depth + 1) {
      depth += 1;
      const row: { parent_id: string | null } | null =
        await this.prisma.libraryFolder.findUnique({
          where: { id: cursor },
          select: { parent_id: true },
        });
      cursor = row?.parent_id ?? null;
    }
    return depth;
  }

  /** Levels from this folder down to its deepest folder, counting itself. */
  private async heightOf(folderId: string): Promise<number> {
    let level = [folderId];
    let height = 0;
    while (level.length && height <= LIBRARY_LIMITS.folder_depth + 1) {
      height += 1;
      level = (
        await this.prisma.libraryFolder.findMany({
          where: { parent_id: { in: level } },
          select: { id: true },
        })
      ).map((row) => row.id);
    }
    return height;
  }

  private async assertFolderNameFree(
    libraryId: string,
    parentId: string | null,
    name: string,
    except?: string,
  ) {
    const clash = await this.prisma.libraryFolder.findFirst({
      where: {
        library_id: libraryId,
        parent_id: parentId,
        name: { equals: name, mode: 'insensitive' },
        ...(except ? { id: { not: except } } : {}),
      },
      select: { id: true },
    });
    if (clash)
      throw new ConflictException(
        `There is already a folder named “${name}” here.`,
      );
  }

  // ----- Tags -----

  async createTag(userId: string, dto: CreateTagDto): Promise<TagView> {
    const access = await openLibrary(this.prisma, userId, dto.project, 'write');
    const count = await this.prisma.libraryTag.count({
      where: { library_id: access.libraryId },
    });
    if (count >= LIBRARY_LIMITS.tags)
      throw new ConflictException(
        `A library holds at most ${LIBRARY_LIMITS.tags} tags. Delete or merge some first.`,
      );
    const nameKey = tagKey(dto.name);
    const clash = await this.prisma.libraryTag.findUnique({
      where: {
        library_id_name_key: {
          library_id: access.libraryId,
          name_key: nameKey,
        },
      },
    });
    if (clash)
      throw new ConflictException(
        `There is already a tag named “${clash.name}”.`,
      );
    const tag = await this.prisma.libraryTag.create({
      data: {
        library_id: access.libraryId,
        name: dto.name,
        name_key: nameKey,
        color: dto.color ?? 'grey',
      },
    });
    return this.tagView(tag, 0);
  }

  async updateTag(
    userId: string,
    tagId: string,
    dto: UpdateTagDto,
  ): Promise<TagView> {
    const { tag, access } = await this.loadTag(userId, tagId, 'write');
    const data: Prisma.LibraryTagUpdateInput = {};
    if (dto.name !== undefined && dto.name !== tag.name) {
      const nameKey = tagKey(dto.name);
      if (nameKey !== tag.name_key) {
        const clash = await this.prisma.libraryTag.findUnique({
          where: {
            library_id_name_key: {
              library_id: access.libraryId,
              name_key: nameKey,
            },
          },
        });
        if (clash)
          throw new ConflictException(
            `There is already a tag named “${clash.name}”. Merge the two instead.`,
          );
      }
      data.name = dto.name;
      data.name_key = nameKey;
    }
    if (dto.color !== undefined) data.color = dto.color;
    const updated = await this.prisma.libraryTag.update({
      where: { id: tagId },
      data,
      include: { _count: { select: { items: true } } },
    });
    return this.tagView(updated, updated._count.items);
  }

  async deleteTag(userId: string, tagId: string): Promise<void> {
    await this.loadTag(userId, tagId, 'write');
    await this.prisma.libraryTag.delete({ where: { id: tagId } });
  }

  /** Gives every paper with this tag the other tag, then deletes this one. */
  async mergeTag(
    userId: string,
    tagId: string,
    intoId: string,
  ): Promise<TagView> {
    if (tagId === intoId)
      throw new ConflictException('Choose a different tag to merge into.');
    const { access } = await this.loadTag(userId, tagId, 'write');
    const { tag: into } = await this.loadTag(userId, intoId, 'write');
    if (into.library_id !== access.libraryId)
      throw new NotFoundException(TAG_NOT_FOUND);
    await this.prisma.$transaction(async (tx) => {
      const links = await tx.libraryItemTag.findMany({
        where: { tag_id: tagId },
        select: { item_id: true },
      });
      await tx.libraryItemTag.createMany({
        data: links.map((link) => ({ item_id: link.item_id, tag_id: intoId })),
        skipDuplicates: true,
      });
      await tx.libraryTag.delete({ where: { id: tagId } });
    });
    const merged = await this.prisma.libraryTag.findUniqueOrThrow({
      where: { id: intoId },
      include: { _count: { select: { items: true } } },
    });
    return this.tagView(merged, merged._count.items);
  }

  // ----- Shared steps -----

  async loadItem(userId: string, itemId: string, action: LibraryAction) {
    const row = await this.prisma.libraryItem.findUnique({
      where: { id: itemId },
      include: {
        ...ITEM_INCLUDE,
        library: { select: { id: true, user_id: true, project_id: true } },
      },
    });
    if (!row) throw new NotFoundException(ITEM_NOT_FOUND);
    const access = await accessToLibrary(
      this.prisma,
      userId,
      row.library,
      action,
      ITEM_NOT_FOUND,
    );
    return { row: row as unknown as ItemRow, access };
  }

  private async loadFolder(
    userId: string,
    folderId: string,
    action: LibraryAction,
  ) {
    const folder = await this.prisma.libraryFolder.findUnique({
      where: { id: folderId },
      include: {
        library: { select: { id: true, user_id: true, project_id: true } },
      },
    });
    if (!folder) throw new NotFoundException(FOLDER_NOT_FOUND);
    const access = await accessToLibrary(
      this.prisma,
      userId,
      folder.library,
      action,
      FOLDER_NOT_FOUND,
    );
    return { folder, access };
  }

  private async loadTag(userId: string, tagId: string, action: LibraryAction) {
    const tag = await this.prisma.libraryTag.findUnique({
      where: { id: tagId },
      include: {
        library: { select: { id: true, user_id: true, project_id: true } },
      },
    });
    if (!tag) throw new NotFoundException(TAG_NOT_FOUND);
    const access = await accessToLibrary(
      this.prisma,
      userId,
      tag.library,
      action,
      TAG_NOT_FOUND,
    );
    return { tag, access };
  }

  /** The folder ids, each checked to belong to the library; one that does not is a 404. */
  private async ownedFolders(
    client: Prisma.TransactionClient | PrismaService,
    libraryId: string,
    ids: string[],
  ) {
    const unique = [...new Set(ids)];
    const rows = await client.libraryFolder.findMany({
      where: { id: { in: unique }, library_id: libraryId },
      select: { id: true },
    });
    if (rows.length !== unique.length)
      throw new NotFoundException(FOLDER_NOT_FOUND);
    return rows.map((row) => row.id);
  }

  private async ownedTags(
    client: Prisma.TransactionClient | PrismaService,
    libraryId: string,
    ids: string[],
  ) {
    const unique = [...new Set(ids)];
    const rows = await client.libraryTag.findMany({
      where: { id: { in: unique }, library_id: libraryId },
      select: { id: true },
    });
    if (rows.length !== unique.length)
      throw new NotFoundException(TAG_NOT_FOUND);
    return rows.map((row) => row.id);
  }

  async view(itemId: string, userId: string): Promise<ItemView> {
    const row = await this.prisma.libraryItem.findUniqueOrThrow({
      where: { id: itemId },
      include: ITEM_INCLUDE,
    });
    return (await this.views(userId, [row]))[0];
  }

  /** Items as this reader sees them: a paper's PDF shows (with its chat's id and title) only while the reader may still read that chat, so someone removed from a chat no longer learns its name or its changes from their library. */
  private async views(userId: string, rows: ItemRow[]): Promise<ItemView[]> {
    const chats = [
      ...new Set(
        rows.flatMap((row) => (row.pdf?.chat_id ? [row.pdf.chat_id] : [])),
      ),
    ];
    const readable = await readableChatIds(this.prisma, userId, chats);
    return rows.map((row) => itemView(row, readable));
  }

  /** An item in the library with this search key, by key, DOI, or arXiv id. */
  private async findByKey(
    libraryId: string,
    key: string,
  ): Promise<string | null> {
    const [kind, ...rest] = key.split(':');
    const value = rest.join(':');
    const row = await this.prisma.libraryItem.findFirst({
      where: {
        library_id: libraryId,
        paper: {
          OR: [
            { paper_key: key },
            ...(kind === 'doi'
              ? [{ doi: { equals: value, mode: 'insensitive' as const } }]
              : []),
            ...(kind === 'arxiv' ? [{ arxiv_id: value }] : []),
          ],
        },
      },
      select: { id: true },
    });
    return row?.id ?? null;
  }

  /** An item in the library that is this paper: the same catalogue row, DOI, or arXiv id. */
  async findExisting(
    libraryId: string,
    paper: { id?: string; doi: string | null; arxiv_id: string | null },
  ): Promise<string | null> {
    const or: Prisma.LibraryItemWhereInput[] = [];
    if (paper.id) or.push({ paper_id: paper.id });
    if (paper.doi)
      or.push({ paper: { doi: { equals: paper.doi, mode: 'insensitive' } } });
    if (paper.arxiv_id) or.push({ paper: { arxiv_id: paper.arxiv_id } });
    if (!or.length) return null;
    const row = await this.prisma.libraryItem.findFirst({
      where: { library_id: libraryId, OR: or },
      select: { id: true },
    });
    return row?.id ?? null;
  }

  async assertRoom(libraryId: string, adding: number) {
    const count = await this.prisma.libraryItem.count({
      where: { library_id: libraryId },
    });
    if (count + adding > LIBRARY_LIMITS.items)
      throw new ConflictException(
        `A library holds at most ${LIBRARY_LIMITS.items.toLocaleString('en-US')} papers, and this one has ${count.toLocaleString('en-US')}. Remove some to save more.`,
      );
  }

  /** Writes an item with a citation key free in the library. Two saves racing for the same key: the loser takes the next one. */
  async createItem(
    access: LibraryAccess,
    userId: string,
    paper: { id: string; title: string; authors: unknown; year: number | null },
    options: {
      pdfId?: string;
      citeKey?: string;
      note?: string | null;
      readStatus?: string;
    },
  ) {
    await this.assertRoom(access.libraryId, 1);
    const generated = baseCiteKey({
      authors: authorsOf(paper.authors),
      year: paper.year,
      title: paper.title,
    });
    for (let attempt = 0; ; attempt += 1) {
      let cite_key: string | null = null;
      if (options.citeKey) {
        const clash = await this.prisma.libraryItem.findFirst({
          where: {
            library_id: access.libraryId,
            cite_key: { equals: options.citeKey, mode: 'insensitive' },
          },
          select: { id: true },
        });
        if (!clash) cite_key = options.citeKey;
      }
      cite_key ??= uniqueCiteKey(
        generated,
        await this.takenKeys(access.libraryId, generated),
      );
      try {
        return await this.prisma.libraryItem.create({
          data: {
            library_id: access.libraryId,
            paper_id: paper.id,
            added_by: userId,
            cite_key,
            pdf_id: options.pdfId ?? null,
            note: options.note ?? null,
            read_status: options.readStatus ?? 'unread',
          },
          select: { id: true },
        });
      } catch (error) {
        if (
          attempt < 3 &&
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002'
        ) {
          const target = JSON.stringify(error.meta ?? {});
          if (target.includes('paper_id')) {
            const existing = await this.findExisting(access.libraryId, {
              id: paper.id,
              doi: null,
              arxiv_id: null,
            });
            if (existing) return { id: existing };
          }
          continue;
        }
        throw error;
      }
    }
  }

  /** The keys in the library that start like this one, lowercased. */
  async takenKeys(libraryId: string, base: string): Promise<Set<string>> {
    const prefix = base.slice(0, Math.max(1, base.length - 2));
    const rows = await this.prisma.libraryItem.findMany({
      where: {
        library_id: libraryId,
        cite_key: { startsWith: prefix, mode: 'insensitive' },
      },
      select: { cite_key: true },
    });
    return new Set(rows.map((row) => row.cite_key.toLowerCase()));
  }

  /** Points items at a PDF of the same paper brought into a chat the library's readers can open: the person's own chats for their library, the project's chats for a project's. */
  async linkPdfs(access: LibraryAccess, userId: string, onlyItems?: string[]) {
    const pdfs = await this.prisma.pDF.findMany({
      where: {
        is_active: true,
        deleted_at: null,
        AND: [{ chat: LIVE_CHAT }],
        OR: [{ doi: { not: null } }, { arxiv_id: { not: null } }],
        ...(access.projectId
          ? { chat: { project_id: access.projectId } }
          : {
              OR: [
                { uploaded_by: userId },
                { chat: { created_by: userId } },
                { chat: { participants: { some: { user_id: userId } } } },
              ],
            }),
      },
      orderBy: { uploaded_at: 'desc' },
      select: { id: true, doi: true, arxiv_id: true },
      take: 2000,
    });
    if (!pdfs.length) return;
    const byDoi = new Map<string, string>();
    const byArxiv = new Map<string, string>();
    for (const pdf of pdfs) {
      const doi = cleanDoi(pdf.doi)?.toLowerCase();
      const arxiv = cleanArxivId(pdf.arxiv_id);
      if (doi && !byDoi.has(doi)) byDoi.set(doi, pdf.id);
      if (arxiv && !byArxiv.has(arxiv)) byArxiv.set(arxiv, pdf.id);
    }
    const items = await this.prisma.libraryItem.findMany({
      where: {
        library_id: access.libraryId,
        ...(onlyItems ? { id: { in: onlyItems } } : {}),
        OR: [{ pdf_id: null }, { NOT: { pdf: { is: LIVE_PDF_ANYWHERE } } }],
        paper: {
          OR: [
            ...(byDoi.size
              ? [
                  {
                    doi: {
                      in: [...byDoi.keys()],
                      mode: 'insensitive' as const,
                    },
                  },
                ]
              : []),
            ...(byArxiv.size
              ? [{ arxiv_id: { in: [...byArxiv.keys()] } }]
              : []),
          ],
        },
      },
      select: { id: true, paper: { select: { doi: true, arxiv_id: true } } },
    });
    for (const item of items) {
      const pdfId =
        (item.paper.doi && byDoi.get(item.paper.doi.toLowerCase())) ||
        (item.paper.arxiv_id && byArxiv.get(item.paper.arxiv_id));
      if (pdfId)
        await this.prisma.libraryItem.update({
          where: { id: item.id },
          data: { pdf_id: pdfId },
        });
    }
  }

  folderView(
    folder: {
      id: string;
      parent_id: string | null;
      name: string;
      position: number;
      created_at: Date;
    },
    count: number,
  ): FolderView {
    return {
      id: folder.id,
      parent_id: folder.parent_id,
      name: folder.name,
      position: folder.position,
      count,
      created_at: folder.created_at.toISOString(),
    };
  }

  tagView(
    tag: { id: string; name: string; color: string; created_at: Date },
    count: number,
  ): TagView {
    return {
      id: tag.id,
      name: tag.name,
      color: tag.color as TagColor,
      count,
      created_at: tag.created_at.toISOString(),
    };
  }

  /** For a write by item id where only reading was checked. */
  assertCanEdit(access: LibraryAccess) {
    if (!access.canEdit) throw new ForbiddenException(READ_ONLY);
  }
}

/** A tag's name compared without regard to case or spacing. */
export function tagKey(name: string): string {
  return name.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();
}

/** What the save form starts from for an uploaded PDF: the title and authors the file names itself when the server found them while reading it (pdf-reading.service.ts), else a title from the file name and no authors. */
export function pdfSuggestion(
  fileName: string,
  sections: unknown,
): { title: string; authors: string[]; from: 'file' | 'name' } {
  const document = (sections as { document?: unknown } | null)?.document as
    { title?: unknown; authors?: unknown } | undefined;
  const title =
    typeof document?.title === 'string' && document.title.trim()
      ? document.title.trim().slice(0, 300)
      : null;
  const authors = Array.isArray(document?.authors)
    ? document.authors
        .filter((name): name is string => typeof name === 'string')
        .map((name) => name.trim())
        .filter(Boolean)
        .slice(0, 100)
    : [];
  return {
    title: title ?? fileTitle(fileName),
    authors,
    from: title || authors.length ? 'file' : 'name',
  };
}

/** A title guessed from a PDF's file name: "noether_1921_idealtheorie.pdf" becomes "noether 1921 idealtheorie". */
export function fileTitle(fileName: string): string {
  return (
    fileName
      .replace(/\.pdf$/i, '')
      .replace(/[_]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 300) || 'Untitled PDF'
  );
}
