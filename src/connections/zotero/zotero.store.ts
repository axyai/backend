/**
 * What a Zotero sync reads and writes, as one typed interface, so the sync says what it needs and not how the database gives it: the connection's sync state and lease, the records that tie Zotero's keys to library rows, and the few library writes a sync makes (folders, papers, items, tags, and what is filed where). PrismaZoteroStore is the database; the tests use an in-memory one with the same rules (zotero.spec.ts). Access is the sync's own business: it only ever writes to the library of the person who connected.
 */
import { Prisma } from '../../../generated/prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import type { ConnectionRow } from '../connections.store';

export type RecordKind = 'collection' | 'item' | 'attachment';

export interface ZoteroRecordRow {
  id: string;
  connection_id: string;
  kind: RecordKind;
  key: string;
  version: number;
  folder_id: string | null;
  item_id: string | null;
  parent_key: string | null;
  name: string | null;
  tags: string[];
  collections: string[];
  pdf_key: string | null;
  pdf_name: string | null;
}

export type NewRecord = Omit<ZoteroRecordRow, 'id'>;

export interface SyncPatch {
  sync_status?: string;
  sync_error?: string | null;
  sync_cursor?: string | null;
  sync_summary?: unknown;
  synced_at?: Date | null;
  sync_claimed_at?: Date | null;
}

/** A paper already in the library, as the sync compares it with what Zotero has. */
export interface KnownItem {
  id: string;
  cite_key: string;
  pdf_id: string | null;
  paper: {
    id: string;
    title: string;
    doi: string | null;
    arxiv_id: string | null;
    sort_title: string;
    year: number | null;
    first_author: string | null;
    library_id: string | null;
  };
}

/** The columns of a private catalogue row (modules/library/catalogue.ts ownPaperData). */
export type PaperData = Record<string, unknown> & { paper_key?: string };

export interface ZoteroStore {
  connection(id: string): Promise<ConnectionRow | null>;
  /** Takes the sync lease when no other sync holds it (none, or one older than `staleBefore`); true when this one may sync. */
  claim(id: string, staleBefore: Date, now: Date): Promise<boolean>;
  updateSync(id: string, patch: SyncPatch): Promise<void>;

  records(connectionId: string): Promise<ZoteroRecordRow[]>;
  /** Writes a record by its connection, kind, and key, made or replaced. */
  putRecord(row: NewRecord): Promise<ZoteroRecordRow>;
  dropRecord(
    connectionId: string,
    kind: RecordKind,
    key: string,
  ): Promise<void>;
  /** The record of a library paper a Zotero sync brought in, for a person. */
  recordOfItem(userId: string, itemId: string): Promise<ZoteroRecordRow | null>;

  /** The person's own library, made on first use. */
  libraryOf(userId: string): Promise<string>;
  folders(
    libraryId: string,
  ): Promise<Array<{ id: string; parent_id: string | null; name: string }>>;
  createFolder(
    libraryId: string,
    parentId: string | null,
    name: string,
  ): Promise<string>;
  updateFolder(
    id: string,
    patch: { name: string; parent_id: string | null },
  ): Promise<void>;
  deleteFolder(id: string): Promise<void>;

  items(libraryId: string): Promise<KnownItem[]>;
  /** The shared catalogue's rows for these paper keys, by key. */
  catalogue(keys: string[]): Promise<Map<string, string>>;
  createPaper(data: PaperData): Promise<string>;
  updatePaper(id: string, data: PaperData): Promise<void>;
  createItem(row: {
    library_id: string;
    paper_id: string;
    added_by: string;
    cite_key: string;
  }): Promise<string>;
  /** Deletes an item and the private catalogue row only it used. */
  deleteItem(libraryId: string, itemId: string): Promise<void>;
  setItemPdf(itemId: string, pdfId: string): Promise<void>;
  /** The DOI and arXiv id of a library paper, for the PDF brought in for it. */
  identifiersOf(
    itemId: string,
  ): Promise<{ doi: string | null; arxiv_id: string | null } | null>;

  tags(libraryId: string): Promise<Array<{ id: string; name_key: string }>>;
  createTag(libraryId: string, name: string): Promise<string>;
  /** Files an item in folders and tags it, and takes it out of others; each change is made once, whatever was there. */
  file(
    itemId: string,
    change: {
      addTags: string[];
      removeTags: string[];
      addFolders: string[];
      removeFolders: string[];
    },
  ): Promise<void>;
}

const strings = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((v): v is string => typeof v === 'string')
    : [];

type RecordRecord = Prisma.ZoteroRecordGetPayload<object>;
const toRecord = (row: RecordRecord): ZoteroRecordRow => ({
  id: row.id,
  connection_id: row.connection_id,
  kind: row.kind as RecordKind,
  key: row.key,
  version: row.version,
  folder_id: row.folder_id,
  item_id: row.item_id,
  parent_key: row.parent_key,
  name: row.name,
  tags: strings(row.tags),
  collections: strings(row.collections),
  pdf_key: row.pdf_key,
  pdf_name: row.pdf_name,
});

export class PrismaZoteroStore implements ZoteroStore {
  constructor(private readonly prisma: PrismaService) {}

  connection(id: string) {
    return this.prisma.connection.findUnique({ where: { id } });
  }
  async claim(id: string, staleBefore: Date, now: Date) {
    const { count } = await this.prisma.connection.updateMany({
      where: {
        id,
        OR: [
          { sync_claimed_at: null },
          { sync_claimed_at: { lt: staleBefore } },
        ],
      },
      data: { sync_claimed_at: now, sync_status: 'syncing', sync_error: null },
    });
    return count > 0;
  }
  async updateSync(id: string, patch: SyncPatch) {
    const { sync_summary, ...rest } = patch;
    await this.prisma.connection.updateMany({
      where: { id },
      data: {
        ...rest,
        ...(sync_summary !== undefined
          ? {
              sync_summary: sync_summary ?? Prisma.DbNull,
            }
          : {}),
      },
    });
  }

  async records(connectionId: string) {
    const rows = await this.prisma.zoteroRecord.findMany({
      where: { connection_id: connectionId },
    });
    return rows.map(toRecord);
  }
  async putRecord(row: NewRecord) {
    const data = {
      ...row,
      tags: row.tags,
      collections: row.collections,
    };
    const saved = await this.prisma.zoteroRecord.upsert({
      where: {
        connection_id_kind_key: {
          connection_id: row.connection_id,
          kind: row.kind,
          key: row.key,
        },
      },
      create: data,
      update: data,
    });
    return toRecord(saved);
  }
  async dropRecord(connectionId: string, kind: RecordKind, key: string) {
    await this.prisma.zoteroRecord.deleteMany({
      where: { connection_id: connectionId, kind, key },
    });
  }
  async recordOfItem(userId: string, itemId: string) {
    const row = await this.prisma.zoteroRecord.findFirst({
      where: {
        kind: 'item',
        item_id: itemId,
        connection: { user_id: userId, provider: 'zotero' },
      },
    });
    return row ? toRecord(row) : null;
  }

  async libraryOf(userId: string) {
    const existing = await this.prisma.library.findUnique({
      where: { user_id: userId },
      select: { id: true },
    });
    if (existing) return existing.id;
    try {
      return (
        await this.prisma.library.create({
          data: { user_id: userId },
          select: { id: true },
        })
      ).id;
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const made = await this.prisma.library.findUnique({
          where: { user_id: userId },
          select: { id: true },
        });
        if (made) return made.id;
      }
      throw error;
    }
  }
  folders(libraryId: string) {
    return this.prisma.libraryFolder.findMany({
      where: { library_id: libraryId },
      select: { id: true, parent_id: true, name: true },
    });
  }
  async createFolder(libraryId: string, parentId: string | null, name: string) {
    const position = await this.prisma.libraryFolder.count({
      where: { library_id: libraryId, parent_id: parentId },
    });
    const row = await this.prisma.libraryFolder.create({
      data: { library_id: libraryId, parent_id: parentId, name, position },
      select: { id: true },
    });
    return row.id;
  }
  async updateFolder(
    id: string,
    patch: { name: string; parent_id: string | null },
  ) {
    await this.prisma.libraryFolder.updateMany({ where: { id }, data: patch });
  }
  async deleteFolder(id: string) {
    await this.prisma.libraryFolder.deleteMany({ where: { id } });
  }

  items(libraryId: string) {
    return this.prisma.libraryItem.findMany({
      where: { library_id: libraryId },
      select: {
        id: true,
        cite_key: true,
        pdf_id: true,
        paper: {
          select: {
            id: true,
            title: true,
            doi: true,
            arxiv_id: true,
            sort_title: true,
            year: true,
            first_author: true,
            library_id: true,
          },
        },
      },
    });
  }
  async catalogue(keys: string[]) {
    if (!keys.length) return new Map<string, string>();
    const rows = await this.prisma.catalogPaper.findMany({
      where: { paper_key: { in: [...new Set(keys)] }, origin: 'index' },
      select: { id: true, paper_key: true },
    });
    return new Map(rows.map((row) => [row.paper_key, row.id]));
  }
  async createPaper(data: PaperData) {
    const row = await this.prisma.catalogPaper.create({
      data: data as Prisma.CatalogPaperUncheckedCreateInput,
      select: { id: true },
    });
    return row.id;
  }
  async updatePaper(id: string, data: PaperData) {
    await this.prisma.catalogPaper.updateMany({
      where: { id, origin: 'person' },
      data,
    });
  }
  async createItem(row: {
    library_id: string;
    paper_id: string;
    added_by: string;
    cite_key: string;
  }) {
    return (
      await this.prisma.libraryItem.create({ data: row, select: { id: true } })
    ).id;
  }
  async deleteItem(libraryId: string, itemId: string) {
    const item = await this.prisma.libraryItem.findFirst({
      where: { id: itemId, library_id: libraryId },
      select: {
        id: true,
        paper_id: true,
        paper: { select: { library_id: true } },
      },
    });
    if (!item) return;
    await this.prisma.$transaction([
      this.prisma.libraryItem.deleteMany({
        where: { id: item.id, library_id: libraryId },
      }),
      ...(item.paper.library_id === libraryId
        ? [
            this.prisma.catalogPaper.deleteMany({
              where: {
                id: item.paper_id,
                library_id: libraryId,
                items: { none: {} },
              },
            }),
          ]
        : []),
    ]);
  }
  async identifiersOf(itemId: string) {
    const row = await this.prisma.libraryItem.findUnique({
      where: { id: itemId },
      select: { paper: { select: { doi: true, arxiv_id: true } } },
    });
    return row?.paper ?? null;
  }
  async setItemPdf(itemId: string, pdfId: string) {
    await this.prisma.libraryItem.updateMany({
      where: { id: itemId, pdf_id: null },
      data: { pdf_id: pdfId },
    });
  }

  tags(libraryId: string) {
    return this.prisma.libraryTag.findMany({
      where: { library_id: libraryId },
      select: { id: true, name_key: true },
    });
  }
  async createTag(libraryId: string, name: string) {
    const name_key = name.toLowerCase();
    const row = await this.prisma.libraryTag.upsert({
      where: { library_id_name_key: { library_id: libraryId, name_key } },
      create: { library_id: libraryId, name, name_key },
      update: {},
      select: { id: true },
    });
    return row.id;
  }
  async file(
    itemId: string,
    change: {
      addTags: string[];
      removeTags: string[];
      addFolders: string[];
      removeFolders: string[];
    },
  ) {
    const writes: Prisma.PrismaPromise<unknown>[] = [];
    if (change.addTags.length)
      writes.push(
        this.prisma.libraryItemTag.createMany({
          data: change.addTags.map((tag_id) => ({ item_id: itemId, tag_id })),
          skipDuplicates: true,
        }),
      );
    if (change.removeTags.length)
      writes.push(
        this.prisma.libraryItemTag.deleteMany({
          where: { item_id: itemId, tag_id: { in: change.removeTags } },
        }),
      );
    if (change.addFolders.length)
      writes.push(
        this.prisma.libraryFolderItem.createMany({
          data: change.addFolders.map((folder_id) => ({
            item_id: itemId,
            folder_id,
          })),
          skipDuplicates: true,
        }),
      );
    if (change.removeFolders.length)
      writes.push(
        this.prisma.libraryFolderItem.deleteMany({
          where: { item_id: itemId, folder_id: { in: change.removeFolders } },
        }),
      );
    if (writes.length) await this.prisma.$transaction(writes);
  }
}
