/**
 * Zotero in the papers library. A sync reads what changed in the person's Zotero library since the version the last one reached (providers/zotero.ts) and brings it into their own Axya library: a collection becomes a folder (nested as in Zotero), an item a paper with Zotero's details, its tags as the library's tags, and filed in the folders of its collections. A paper whose DOI or arXiv id the catalogue knows is linked to that row; any other is kept with Zotero's details and matched with the indexes in the background (modules/library/library-match.service.ts), as an imported file's entries are. A paper already in the library (the same DOI, arXiv id, or title, year, and first author) is taken as Zotero's rather than saved twice.
 *
 * Zotero is the source: a paper or folder changed there is changed here, one deleted or trashed there is deleted here, and a tag or a collection taken off an item there is taken off here. What the person did here is left alone: their own tags, folders, notes, and reading state, and a paper or folder they deleted here is not brought back. Records (zotero.store.ts) tie each Zotero key to its row and keep what the sync last applied, which is what makes both true. A sync that stops partway leaves the version where it was, so the next one reads the same changes again and the records make that harmless.
 *
 * Syncs run in the background, one at a time on each server, under a lease on the connection so two servers never sync one account at once. The first starts as soon as Zotero is connected, and "Sync now" starts another. A PDF attached to a paper in Zotero is not copied in a sync: it is fetched when the person adds the paper to a chat, and read there as an upload is, under the same plan limits (`pdfToChat`).
 */
import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  PayloadTooLargeException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { PlanLimitsService } from '../../common/plan-limits.service';
import { sizeInWords, uploadLimit } from '../../common/plan-limits';
import { assertChatAccess } from '../../common/access/chat-access';
import {
  buildStorageKey,
  StorageFolder,
} from '../../common/config/storage.config';
import { StorageService } from '../../modules/storage/storage.service';
import { PDFService } from '../../modules/pdf/pdf.service';
import { LibraryMatchService } from '../../modules/library/library-match.service';
import { familyKey, titleKey } from '../../modules/papers/identifiers';
import { ownPaperData, pendingKeyOf } from '../../modules/library/catalogue';
import { chooseCiteKey } from '../../modules/library/citation';
import { familyName } from '../../modules/library/names';
import { LIBRARY_LIMITS } from '../../modules/library/library.types';
import {
  ConnectionsService,
  failureOf,
  SYNC_LEASE_MS,
} from '../connections.service';
import { ProviderError } from '../oauth';
import { guardedHttp } from '../providers/provider';
import {
  zoteroLibrary,
  type ZoteroChanges,
  type ZoteroLibrary,
} from '../providers/zotero';
import {
  citationOf,
  folderName,
  isStoredPdf,
  isWork,
  parentsFirst,
  tagsOf,
} from './zotero-map';
import {
  PrismaZoteroStore,
  type KnownItem,
  type NewRecord,
  type ZoteroRecordRow,
  type ZoteroStore,
} from './zotero.store';

/** A sync's lease older than this is taken as lost (a restart) and may be claimed again. */
export const STALE_SYNC_MS = SYNC_LEASE_MS;
/** The lease is renewed, and the progress told, after this many items. */
const RENEW_EVERY = 50;

export interface SyncSummary {
  added: number;
  updated: number;
  removed: number;
  folders: number;
  /** Items not brought in: no title, the library full, or the same paper twice in Zotero. */
  skipped: number;
  /** The Zotero library holds more than one sync reads. */
  truncated: boolean;
}

const FAILED = 'Your Zotero library could not be synced. Try again.';
/** A paper's columns a sync never changes once it is made: its key, its library, and what matching is waiting on (set only when the identifier changes). */
const KEPT_ON_UPDATE = new Set(['paper_key', 'library_id', 'pending_key']);

/** The key a paper is compared by when it has no identifier: its title, year, and first author, reduced. */
const titleMatch = (title: string, year: number | null, first: string | null) =>
  `${title}|${year ?? ''}|${first ?? ''}`;

@Injectable()
export class ZoteroSyncService {
  private readonly logger = new Logger(ZoteroSyncService.name);
  store: ZoteroStore;
  /** Zotero's API; a test puts a fake here. */
  api: ZoteroLibrary = zoteroLibrary(guardedHttp('zotero'));
  /** Checks the person may add to the chat; replaced in tests. */
  canWrite: (userId: string, chatId: string) => Promise<void>;
  now: () => Date = () => new Date();
  private readonly inFlight = new Map<string, Promise<void>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly plans: PlanLimitsService,
    private readonly connections: ConnectionsService,
    @Optional() private readonly storage?: StorageService,
    @Optional() private readonly pdfs?: PDFService,
    @Optional() private readonly matcher?: LibraryMatchService,
  ) {
    this.store = new PrismaZoteroStore(prisma);
    this.canWrite = async (userId, chatId) => {
      await assertChatAccess(this.prisma, userId, chatId, 'write');
    };
  }

  /** "Sync now": starts a sync of the person's Zotero library and answers at once with how it stands. */
  async syncNow(userId: string) {
    await this.plans.assertEntitled(userId, 'connections');
    const connection = await this.connections.active(userId, 'zotero');
    this.schedule(connection.id);
    return { status: 'syncing' as const };
  }

  /** Starts a sync in the background and returns at once; an account another sync holds is left to it. */
  schedule(connectionId: string): void {
    if (this.inFlight.has(connectionId)) return;
    const now = this.now();
    const run = this.store
      .claim(connectionId, new Date(now.getTime() - STALE_SYNC_MS), now)
      .then((claimed) => (claimed ? this.run(connectionId) : undefined))
      .catch((error: unknown) =>
        this.logger.error(
          `A Zotero sync failed unexpectedly: ${(error as Error)?.name}`,
        ),
      )
      .finally(() => this.inFlight.delete(connectionId));
    this.inFlight.set(connectionId, run);
  }

  /** Resolves when the sync of this account running on this server ends (at once when none is). */
  async settled(connectionId: string): Promise<void> {
    await this.inFlight.get(connectionId);
  }

  private async run(connectionId: string): Promise<void> {
    const row = await this.store.connection(connectionId);
    if (!row) return;
    try {
      const allowance = await this.plans.allowance(row.user_id);
      if (!allowance.entitlements.connections)
        throw new ProviderError(
          'refused',
          `Syncing Zotero comes with Max and Ultra, and your plan is ${allowance.name}.`,
        );
      const apiKey = await this.connections.accessToken(connectionId);
      const since = Number(row.sync_cursor ?? 0);
      const changes = await this.api.changes(
        apiKey,
        row.account_id,
        Number.isInteger(since) && since >= 0 ? since : 0,
      );
      const libraryId = await this.store.libraryOf(row.user_id);
      const summary = await this.apply(
        connectionId,
        row.user_id,
        libraryId,
        changes,
      );
      await this.store.updateSync(connectionId, {
        sync_status: 'ready',
        sync_error: null,
        sync_cursor: String(changes.version),
        sync_summary: summary,
        synced_at: this.now(),
        sync_claimed_at: null,
      });
      if (summary.added + summary.updated > 0) this.matcher?.kick();
    } catch (error) {
      const failure = failureOf(error);
      if (!(error instanceof ProviderError))
        this.logger.error(`Syncing Zotero failed: ${(error as Error)?.name}`);
      // A key the person deleted at Zotero answers 403: the account has to be connected again.
      const revoked =
        error instanceof ProviderError &&
        (error.status === 403 || error.status === 401);
      if (revoked)
        await this.connections.store
          .updateConnection(connectionId, {
            status: 'reconnect',
            last_error: 'refused',
          })
          .catch(() => undefined);
      await this.store
        .updateSync(connectionId, {
          sync_status: 'failed',
          sync_error: revoked
            ? 'Zotero stopped accepting Axya. Connect it again.'
            : error instanceof ProviderError
              ? failure.message
              : FAILED,
          sync_claimed_at: null,
        })
        .catch(() => undefined);
    }
  }

  /** Brings one sync's changes into the library. Exposed for the tests, which give it changes directly. */
  async apply(
    connectionId: string,
    userId: string,
    libraryId: string,
    changes: ZoteroChanges,
  ): Promise<SyncSummary> {
    const summary: SyncSummary = {
      added: 0,
      updated: 0,
      removed: 0,
      folders: 0,
      skipped: 0,
      truncated: changes.truncated,
    };
    const records = new Map(
      (await this.store.records(connectionId)).map((row) => [
        `${row.kind}:${row.key}`,
        row,
      ]),
    );
    const put = async (row: NewRecord) => {
      const saved = await this.store.putRecord(row);
      records.set(`${saved.kind}:${saved.key}`, saved);
      return saved;
    };
    const drop = async (kind: ZoteroRecordRow['kind'], key: string) => {
      await this.store.dropRecord(connectionId, kind, key);
      records.delete(`${kind}:${key}`);
    };
    const blank = (kind: ZoteroRecordRow['kind'], key: string): NewRecord => ({
      connection_id: connectionId,
      kind,
      key,
      version: 0,
      folder_id: null,
      item_id: null,
      parent_key: null,
      name: null,
      tags: [],
      collections: [],
      pdf_key: null,
      pdf_name: null,
    });
    const folderOf = (key: string | false | undefined) =>
      typeof key === 'string'
        ? (records.get(`collection:${key}`)?.folder_id ?? null)
        : null;

    /* ---------- Collections, as folders ---------- */
    const folders = await this.store.folders(libraryId);
    const parentOf = new Map(folders.map((f) => [f.id, f.parent_id]));
    const depthOf = (id: string | null) => {
      let depth = 0;
      for (
        let at = id;
        at && depth <= LIBRARY_LIMITS.folder_depth;
        at = parentOf.get(at) ?? null
      )
        depth += 1;
      return depth;
    };
    const mapped = new Set(
      [...records.values()].flatMap((row) =>
        row.folder_id ? [row.folder_id] : [],
      ),
    );
    const goneCollections = new Set(changes.deleted.collections);
    for (const collection of changes.collections)
      if (collection.data.deleted) goneCollections.add(collection.key);
    for (const collection of parentsFirst(changes.collections)) {
      if (goneCollections.has(collection.key)) continue;
      const record = records.get(`collection:${collection.key}`);
      const name = folderName(collection);
      const parent = folderOf(collection.data.parentCollection);
      if (record) {
        if (record.folder_id && parent !== record.folder_id) {
          await this.store.updateFolder(record.folder_id, {
            name,
            parent_id: parent,
          });
          parentOf.set(record.folder_id, parent);
        }
        await put({ ...record, version: collection.version, name });
        continue;
      }
      // A folder of the same name in the same place is taken as this collection's, so connecting again does not make a second.
      const same = folders.find(
        (f) =>
          f.parent_id === parent &&
          f.name.toLowerCase() === name.toLowerCase() &&
          !mapped.has(f.id),
      );
      let folderId = same?.id ?? null;
      if (!folderId) {
        // A library full of folders, or one nested too deep, leaves the collection out; a later sync tries again.
        if (
          folders.length >= LIBRARY_LIMITS.folders ||
          depthOf(parent) + 1 > LIBRARY_LIMITS.folder_depth
        )
          continue;
        folderId = await this.store.createFolder(libraryId, parent, name);
        folders.push({ id: folderId, parent_id: parent, name });
        parentOf.set(folderId, parent);
        summary.folders += 1;
      }
      mapped.add(folderId);
      await put({
        ...blank('collection', collection.key),
        version: collection.version,
        folder_id: folderId,
        name,
      });
    }
    for (const key of goneCollections) {
      const record = records.get(`collection:${key}`);
      if (!record) continue;
      if (record.folder_id) await this.store.deleteFolder(record.folder_id);
      await drop('collection', key);
    }

    /* ---------- Items, as papers ---------- */
    const known = new Map(
      (await this.store.items(libraryId)).map((row) => [row.id, row]),
    );
    const byDoi = new Map<string, string>();
    const byArxiv = new Map<string, string>();
    const byTitle = new Map<string, string>();
    const remember = (item: KnownItem) => {
      if (item.paper.doi) byDoi.set(item.paper.doi.toLowerCase(), item.id);
      if (item.paper.arxiv_id) byArxiv.set(item.paper.arxiv_id, item.id);
      if (item.paper.sort_title)
        byTitle.set(
          titleMatch(
            item.paper.sort_title,
            item.paper.year,
            item.paper.first_author,
          ),
          item.id,
        );
    };
    for (const item of known.values()) remember(item);
    const taken = new Set(
      [...known.values()].map((item) => item.cite_key.toLowerCase()),
    );
    const claimed = new Set(
      [...records.values()].flatMap((row) =>
        row.kind === 'item' && row.item_id ? [row.item_id] : [],
      ),
    );
    const works = changes.items.filter((item) => isWork(item.data));
    const catalogue = await this.store.catalogue(
      works.flatMap((item) => {
        const record = citationOf(item.data);
        const key = record ? pendingKeyOf(record) : null;
        return key ? [key] : [];
      }),
    );
    const tags = new Map(
      (await this.store.tags(libraryId)).map((tag) => [tag.name_key, tag.id]),
    );
    const tagIds = async (names: string[], create: boolean) => {
      const ids: string[] = [];
      for (const name of names) {
        let id = tags.get(name.toLowerCase());
        if (!id && create && tags.size < LIBRARY_LIMITS.tags) {
          id = await this.store.createTag(libraryId, name);
          tags.set(name.toLowerCase(), id);
        }
        if (id) ids.push(id);
      }
      return ids;
    };
    const lower = (names: string[]) =>
      new Set(names.map((name) => name.toLowerCase()));
    const removeItem = async (record: ZoteroRecordRow) => {
      if (record.item_id) {
        await this.store.deleteItem(libraryId, record.item_id);
        known.delete(record.item_id);
        summary.removed += 1;
      }
      await drop('item', record.key);
    };
    const goneItems = new Set(changes.deleted.items);
    for (const item of changes.items)
      if (item.data.deleted) goneItems.add(item.key);

    let done = 0;
    for (const item of works) {
      done += 1;
      if (done % RENEW_EVERY === 0)
        await this.store.updateSync(connectionId, {
          sync_claimed_at: this.now(),
          sync_summary: { done, total: works.length },
        });
      const record = records.get(`item:${item.key}`);
      if (goneItems.has(item.key)) {
        if (record) await removeItem(record);
        continue;
      }
      const work = citationOf(item.data);
      if (!work) {
        summary.skipped += 1;
        continue;
      }
      // A paper the person deleted here stays deleted.
      if (record && !record.item_id) {
        await put({ ...record, version: item.version });
        continue;
      }
      let itemId = record?.item_id ?? null;
      const pending = pendingKeyOf(work);
      const current = itemId ? known.get(itemId) : undefined;
      if (itemId && !current) itemId = null;
      if (itemId && current) {
        // Zotero's details replace those of a paper it described; a paper the indexes describe keeps theirs.
        if (current.paper.library_id === libraryId) {
          const fields = Object.fromEntries(
            Object.entries(ownPaperData(work, libraryId, pending)).filter(
              ([name]) => !KEPT_ON_UPDATE.has(name),
            ),
          );
          const identifierChanged =
            (work.doi?.toLowerCase() ?? null) !==
              (current.paper.doi?.toLowerCase() ?? null) ||
            (work.arxivId ?? null) !== (current.paper.arxiv_id ?? null);
          await this.store.updatePaper(current.paper.id, {
            ...fields,
            ...(identifierChanged
              ? {
                  pending_key: pending,
                  match_attempts: 0,
                  match_error: null,
                  checked_at: null,
                }
              : {}),
          });
        }
        summary.updated += 1;
      } else {
        const first = work.authors.length
          ? familyKey(familyName(work.authors[0]))
          : null;
        const twin =
          (work.doi && byDoi.get(work.doi.toLowerCase())) ||
          (work.arxivId && byArxiv.get(work.arxivId)) ||
          byTitle.get(titleMatch(titleKey(work.title ?? ''), work.year, first));
        if (twin && claimed.has(twin)) {
          // The same paper twice in Zotero: the first is the library's, the second is left out.
          summary.skipped += 1;
          await put({ ...blank('item', item.key), version: item.version });
          continue;
        }
        if (twin) itemId = twin;
        else {
          if (known.size >= LIBRARY_LIMITS.items) {
            summary.skipped += 1;
            continue;
          }
          let paperId = pending ? catalogue.get(pending) : undefined;
          if (!paperId)
            paperId = await this.store.createPaper(
              ownPaperData(work, libraryId, pending),
            );
          const cite_key = chooseCiteKey(work, taken);
          itemId = await this.store.createItem({
            library_id: libraryId,
            paper_id: paperId,
            added_by: userId,
            cite_key,
          });
          const made: KnownItem = {
            id: itemId,
            cite_key,
            pdf_id: null,
            paper: {
              id: paperId,
              title: work.title ?? '',
              doi: work.doi,
              arxiv_id: work.arxivId,
              sort_title: titleKey(work.title ?? ''),
              year: work.year,
              first_author: first,
              library_id: catalogue.has(pending ?? '') ? null : libraryId,
            },
          };
          known.set(itemId, made);
          remember(made);
          summary.added += 1;
        }
        claimed.add(itemId);
      }
      // Tags and folders: what Zotero added is added; what it took off since the last sync is taken off; the person's own stay.
      const names = tagsOf(item.data);
      const before = record?.tags ?? [];
      const now = lower(names);
      const was = lower(before);
      const collections = (item.data.collections ?? []).filter(
        (key) => typeof key === 'string',
      );
      const wasIn = record?.collections ?? [];
      await this.store.file(itemId, {
        addTags: await tagIds(
          names.filter((name) => !was.has(name.toLowerCase())),
          true,
        ),
        removeTags: await tagIds(
          before.filter((name) => !now.has(name.toLowerCase())),
          false,
        ),
        addFolders: collections.flatMap((key) => folderOf(key) ?? []),
        removeFolders: wasIn
          .filter((key) => !collections.includes(key))
          .flatMap((key) => folderOf(key) ?? []),
      });
      await put({
        ...(record ?? blank('item', item.key)),
        version: item.version,
        item_id: itemId,
        tags: names,
        collections,
      });
    }

    /* ---------- PDFs attached to items ---------- */
    const touched = new Set<string>();
    for (const item of changes.items) {
      if (item.data.itemType !== 'attachment') continue;
      const record = records.get(`attachment:${item.key}`);
      if (record?.parent_key) touched.add(record.parent_key);
      if (goneItems.has(item.key) || !isStoredPdf(item.data)) {
        if (record) await drop('attachment', item.key);
        continue;
      }
      const parent = item.data.parentItem as string;
      touched.add(parent);
      await put({
        ...(record ?? blank('attachment', item.key)),
        version: item.version,
        parent_key: parent,
        name: (item.data.filename ?? item.data.title ?? 'Attachment.pdf').slice(
          0,
          300,
        ),
      });
    }
    for (const key of goneItems) {
      const record = records.get(`item:${key}`);
      if (record) await removeItem(record);
      const attachment = records.get(`attachment:${key}`);
      if (attachment) {
        if (attachment.parent_key) touched.add(attachment.parent_key);
        await drop('attachment', key);
      }
    }
    for (const parent of touched) {
      const record = records.get(`item:${parent}`);
      if (!record) continue;
      const [pdf] = [...records.values()]
        .filter((row) => row.kind === 'attachment' && row.parent_key === parent)
        .sort((a, b) => a.key.localeCompare(b.key));
      if ((pdf?.key ?? null) !== record.pdf_key)
        await put({
          ...record,
          pdf_key: pdf?.key ?? null,
          pdf_name: pdf?.name ?? null,
        });
    }
    return summary;
  }

  /** Fetches the PDF attached in Zotero to a paper of the person's library and adds it to a chat, read as an uploaded PDF is: the plan's file size, the chat's and the account's room, and the month's count of files all apply. Answers with the PDF as the chat has it. */
  async pdfToChat(userId: string, itemId: string, chatId: string) {
    await this.plans.assertEntitled(userId, 'connections');
    const connection = await this.connections.active(userId, 'zotero');
    const record = await this.store.recordOfItem(userId, itemId);
    if (!record || record.connection_id !== connection.id || !record.pdf_key)
      throw new NotFoundException('This paper has no PDF in Zotero.');
    await this.canWrite(userId, chatId);
    if (!this.storage || !this.pdfs)
      throw new BadRequestException('PDFs cannot be stored on this server.');
    const allowance = await this.plans.allowance(userId);
    const limit = uploadLimit(allowance.limits, 'upload_bytes').limit;
    let bytes: Buffer;
    try {
      bytes = await this.api.file(
        await this.connections.accessToken(connection.id),
        connection.account_id,
        record.pdf_key,
        limit,
      );
    } catch (error) {
      const failure = failureOf(error);
      if (failure.kind === 'malformed')
        throw new PayloadTooLargeException(
          `This PDF is larger than the ${sizeInWords(limit)} ${allowance.name} reads.`,
        );
      if (error instanceof ProviderError && error.status === 404)
        throw new NotFoundException(
          'Zotero no longer has this PDF. Sync Zotero and try again.',
        );
      throw new BadRequestException({
        statusCode: 400,
        code: 'provider',
        message: failure.message,
      });
    }
    if (bytes.subarray(0, 5).toString('latin1') !== '%PDF-')
      throw new BadRequestException('Zotero sent a file that is not a PDF.');
    await this.pdfs.ensureRoom(userId, chatId, bytes.length);
    const fileName = (record.pdf_name ?? 'Zotero.pdf').replace(/[\\/]/g, ' ');
    const key = buildStorageKey(this.storage.getEnv(), {
      folder: StorageFolder.PDF,
      userId,
      chatId,
      fileName,
    });
    await this.storage.uploadFile(key, bytes, 'application/pdf');
    const paper = await this.store.identifiersOf(itemId);
    const pdf = await this.pdfs.createPDF({
      chatId,
      fileName,
      fileSize: bytes.length,
      s3Key: key,
      sourceType: 'zotero',
      doi: paper?.doi ?? undefined,
      arxivId: paper?.arxiv_id ?? undefined,
      uploadedBy: userId,
      bytes,
    });
    await this.store.setItemPdf(itemId, pdf.id);
    await this.plans
      .count(userId, 'files_uploaded', 1, null)
      .catch(() => undefined);
    return { pdf_id: pdf.id, chat_id: chatId, file_name: pdf.file_name };
  }
}
