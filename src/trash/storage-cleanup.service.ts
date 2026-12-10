/**
 * Removes from the bucket what a thing deleted for good stored there: a paper's PDF and its parsed sidecar (`<key>.axdoc.json`), a recording's file and the stills taken from it, the pictures on a chat's whiteboards (`storage:<key>` in a panel's versions), files attached to its messages, and for an account everything under its own prefixes. It runs after the database rows are gone, in three steps: `collect` reads the keys the rows to be deleted point at (before they go), `remove` deletes each key that no remaining row still points at (a trashed row counts, since it may be restored), and a key the bucket refused is written to `storage_deletions` and retried in the background with a growing wait (`retryDue`, run by the purge job under its own advisory lock), then kept with its last error once the tries run out, so nothing is left in the bucket without a record. An object already missing counts as removed.
 */
import { Injectable, Logger, Optional } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../modules/storage/storage.service';
import {
  StorageFolder,
  isChatPictureKey,
} from '../common/config/storage.config';

/** Tries before an object is left on the record as not deleted. */
export const MAX_DELETE_ATTEMPTS = 8;
/** How long after its address was issued an upload is looked at: the address lasts an hour, and a day leaves room for a slow page to add the file. */
export const ISSUED_UPLOAD_GRACE_MS = 24 * 60 * 60_000;
/** How many queued keys one retry run takes. */
const RETRY_BATCH = 50;
/** The wait before try n + 1: one minute, doubling, at most a day. */
export const retryWait = (attempts: number) =>
  Math.min(24 * 60, 2 ** Math.max(0, attempts - 1)) * 60_000;

const SIDECAR = '.axdoc.json';
const STORAGE_REF = /storage:([A-Za-z0-9._\-/]+)/g;

/** The rows going for good, by id. */
export interface DeletionScope {
  projectIds?: string[];
  chatIds?: string[];
  panelIds?: string[];
  pdfIds?: string[];
  recordingIds?: string[];
  /** Papers and recordings added by this person anywhere (they go with the account). */
  uploaderId?: string;
}

export interface CollectedKeys {
  keys: string[];
  /** Panels whose shared note documents should be forgotten with them. */
  panelIds: string[];
  /** File rows attached only inside the scope, deleted once the messages and projects that held them are gone. */
  fileIds: string[];
}

export interface RemovalReport {
  removed: number;
  /** Still pointed at by another row, so left in place. */
  kept: number;
  /** The bucket refused; recorded for retry. */
  queued: number;
}

type Db = Pick<
  PrismaService,
  | 'pDF'
  | 'panelVersion'
  | 'panel'
  | 'messageFile'
  | 'projectFile'
  | 'file'
  | 'recording'
  | 'sourceFile'
>;

const unique = (values: Iterable<string>) =>
  [...new Set(values)].filter(Boolean);

/** The keys a panel version's content names as `storage:<key>`. */
export function storageKeysIn(content: string): string[] {
  const keys: string[] = [];
  for (const match of content.matchAll(STORAGE_REF)) {
    const key = match[1];
    if (!key.split('/').some((part) => part === '..' || part === '.'))
      keys.push(key);
  }
  return keys;
}

@Injectable()
export class StorageCleanupService {
  private readonly logger = new Logger(StorageCleanupService.name);
  now = () => new Date();

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly storage?: StorageService,
  ) {}

  /** The keys the rows in `scope` point at, read before they are deleted (inside the deleting transaction when there is one). */
  async collect(
    scope: DeletionScope,
    db: Db = this.prisma,
  ): Promise<CollectedKeys> {
    const projectIds = scope.projectIds ?? [];
    const chatIds = scope.chatIds ?? [];
    const pdfIds = scope.pdfIds ?? [];
    const panelScope = scope.panelIds ?? [];
    const chatsIn = [
      ...(chatIds.length ? [{ chat_id: { in: chatIds } }] : []),
      ...(projectIds.length
        ? [{ chat: { project_id: { in: projectIds } } }]
        : []),
    ];
    const pdfWhere = [
      ...chatsIn,
      ...(pdfIds.length ? [{ id: { in: pdfIds } }] : []),
      ...(scope.uploaderId ? [{ uploaded_by: scope.uploaderId }] : []),
    ];
    const panelWhere = [
      ...chatsIn,
      ...(panelScope.length ? [{ id: { in: panelScope } }] : []),
    ];
    const recordingIds = scope.recordingIds ?? [];
    const recordingWhere = [
      ...chatsIn,
      ...(recordingIds.length ? [{ id: { in: recordingIds } }] : []),
      ...(scope.uploaderId ? [{ created_by: scope.uploaderId }] : []),
    ];
    const recordings = recordingWhere.length
      ? await db.recording.findMany({
          where: { OR: recordingWhere },
          select: { s3_key: true, stills: { select: { s3_key: true } } },
        })
      : [];
    // Trashed rows are read too: everything in the scope goes, whatever its state.
    const pdfs = pdfWhere.length
      ? await db.pDF.findMany({
          where: { OR: pdfWhere },
          select: { s3_key: true },
        })
      : [];
    const panels = panelWhere.length
      ? await db.panel.findMany({
          where: { OR: panelWhere },
          select: { id: true },
        })
      : [];
    const panelIds = panels.map((panel) => panel.id);
    const versions = panelIds.length
      ? await db.panelVersion.findMany({
          where: {
            panel_id: { in: panelIds },
            content: { contains: 'storage:' },
          },
          select: { content: true, panel: { select: { chat_id: true } } },
        })
      : [];
    const attached = chatsIn.length
      ? await db.messageFile.findMany({
          where: {
            message: {
              OR: [
                ...(chatIds.length ? [{ chat_id: { in: chatIds } }] : []),
                ...(projectIds.length
                  ? [{ chat: { project_id: { in: projectIds } } }]
                  : []),
              ],
            },
          },
          select: { file_id: true },
        })
      : [];
    const projectFiles = projectIds.length
      ? await db.projectFile.findMany({
          where: { project_id: { in: projectIds } },
          select: { file_id: true },
        })
      : [];
    const fileIds = unique([
      ...attached.map((row) => row.file_id),
      ...projectFiles.map((row) => row.file_id),
    ]);
    const files = fileIds.length
      ? await db.file.findMany({
          where: { id: { in: fileIds } },
          select: { url: true },
        })
      : [];
    // A PDF linked to a project from a provider is kept in the bucket by its link (connections/); one linked in a chat is a paper, collected above.
    const linked =
      projectIds.length && db.sourceFile
        ? await db.sourceFile.findMany({
            where: {
              s3_key: { not: null },
              source: { project_id: { in: projectIds } },
            },
            select: { s3_key: true },
          })
        : [];
    const keys = unique([
      ...linked.flatMap((file) => (file.s3_key ? [file.s3_key] : [])),
      ...pdfs.flatMap((pdf) => [pdf.s3_key, `${pdf.s3_key}${SIDECAR}`]),
      ...recordings.flatMap((recording) => [
        recording.s3_key,
        ...recording.stills.map((still) => still.s3_key),
      ]),
      // A panel's content is written by whoever edits it, so a key it names is taken only when it is a picture uploaded to the panel's own chat; any other key (someone else's paper, recording, or picture) is not this panel's to delete.
      ...versions.flatMap((version) =>
        storageKeysIn(version.content).filter((key) =>
          isChatPictureKey(key, version.panel?.chat_id ?? ''),
        ),
      ),
      ...files
        .map((file) => this.keyOf(file.url))
        .filter((key): key is string => Boolean(key)),
    ]);
    return { keys, panelIds, fileIds };
  }

  /** Every key the account stored under its own prefixes ({env}/{folder}/usr_{id}/), listed from the bucket; empty when storage is not set up or the listing fails (the keys its rows named are still collected). */
  async keysOfAccount(userId: string): Promise<string[]> {
    if (!this.storage?.configured) return [];
    const env = this.storage.getEnv() || 'prod';
    const safe = userId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const found: string[] = [];
    for (const folder of Object.values(StorageFolder)) {
      try {
        found.push(
          ...(await this.storage.listKeys(`${env}/${folder}/usr_${safe}/`)),
        );
      } catch (error) {
        this.logger.warn(
          `Could not list ${folder} for an account being deleted: ${(error as Error)?.name ?? 'error'}`,
        );
      }
    }
    return found;
  }

  /** Deletes the File rows of `fileIds` that no message or project holds any more, and returns their keys. */
  async dropOrphanFiles(fileIds: string[]): Promise<string[]> {
    if (fileIds.length === 0) return [];
    const orphans = await this.prisma.file.findMany({
      where: {
        id: { in: fileIds },
        message_files: { none: {} },
        project_files: { none: {} },
      },
      select: { id: true, url: true },
    });
    if (orphans.length === 0) return [];
    await this.prisma.file.deleteMany({
      where: { id: { in: orphans.map((file) => file.id) } },
    });
    return orphans
      .map((file) => this.keyOf(file.url))
      .filter((key): key is string => Boolean(key));
  }

  /** The key a stored address names: an address on this server's bucket, or a bare key. */
  keyOf(url: string | null | undefined): string | null {
    if (!url) return null;
    const fromUrl = this.storage?.keyOfUrl(url);
    if (fromUrl) return fromUrl;
    return /^[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/usr_/.test(url) ? url : null;
  }

  /** Upload addresses issued more than a day ago (`issued_uploads`): the object of each that no row points at (uploaded, then never added) is deleted, and the records go. Answers the removal and how many records were looked at. */
  async sweepIssuedUploads(
    limit: number,
  ): Promise<RemovalReport & { looked: number }> {
    const before = new Date(this.now().getTime() - ISSUED_UPLOAD_GRACE_MS);
    const due = await this.prisma.issuedUpload.findMany({
      where: { issued_at: { lt: before } },
      orderBy: { issued_at: 'asc' },
      take: limit,
      select: { key: true },
    });
    if (due.length === 0) return { removed: 0, kept: 0, queued: 0, looked: 0 };
    const keys = due.map((row) => row.key);
    // A key in use is kept; one the bucket refused is recorded in storage_deletions and retried there, so the record here can go either way.
    const report = await this.remove(keys, 'upload never added');
    await this.prisma.issuedUpload.deleteMany({ where: { key: { in: keys } } });
    return { ...report, looked: keys.length };
  }

  /** Whether any remaining row (trashed ones included) still points at the key, so it must stay. */
  async referenced(key: string): Promise<boolean> {
    if (key.endsWith(SIDECAR)) {
      const base = key.slice(0, -SIDECAR.length);
      return (await this.prisma.pDF.count({ where: { s3_key: base } })) > 0;
    }
    const [pdfs, files, avatars, pictures, recordings, stills, linked] =
      await Promise.all([
        this.prisma.pDF.count({ where: { s3_key: key } }),
        this.prisma.file.count({ where: { url: { endsWith: key } } }),
        this.prisma.user.count({ where: { avatar_url: { endsWith: key } } }),
        key.includes(`/${StorageFolder.IMAGE}/`)
          ? this.prisma.panelVersion.count({
              where: { content: { contains: `storage:${key}` } },
            })
          : Promise.resolve(0),
        this.prisma.recording.count({ where: { s3_key: key } }),
        this.prisma.recordingStill.count({ where: { s3_key: key } }),
        // A PDF a linked source keeps for a project (connections/).
        this.prisma.sourceFile.count({ where: { s3_key: key } }),
      ]);
    return pdfs + files + avatars + pictures + recordings + stills + linked > 0;
  }

  /** Deletes each key no row points at; a refusal is recorded for retry. Never throws: a route that deleted rows for good still answers. */
  async remove(keys: string[], reason: string): Promise<RemovalReport> {
    const report: RemovalReport = { removed: 0, kept: 0, queued: 0 };
    for (const key of unique(keys)) {
      try {
        if (await this.referenced(key)) {
          report.kept += 1;
          continue;
        }
      } catch (error) {
        // Unsure whether it is still used: it is not deleted now, and the retry checks again.
        await this.record(key, reason, error);
        report.queued += 1;
        continue;
      }
      try {
        await this.removeObject(key);
        await this.prisma.storageDeletion
          .deleteMany({ where: { key } })
          .catch(() => undefined);
        report.removed += 1;
      } catch (error) {
        await this.record(key, reason, error);
        report.queued += 1;
      }
    }
    if (report.queued)
      this.logger.warn(
        `${report.queued} stored objects could not be removed now (${reason}); they are recorded and will be tried again.`,
      );
    return report;
  }

  private async removeObject(key: string) {
    if (!this.storage?.configured)
      throw Object.assign(
        new Error('File storage is not set up on this server.'),
        {
          name: 'StorageNotConfigured',
        },
      );
    await this.storage.removeObject(key);
  }

  /** Writes or bumps the key's row: one more attempt, its error (the error's name and message, never a body), and when to try next. */
  private async record(key: string, reason: string, error: unknown) {
    const message = `${(error as Error)?.name ?? 'Error'}: ${String((error as Error)?.message ?? error).slice(0, 300)}`;
    try {
      const existing = await this.prisma.storageDeletion.findUnique({
        where: { key },
        select: { attempts: true },
      });
      const attempts = (existing?.attempts ?? 0) + 1;
      const now = this.now();
      const data = {
        reason,
        attempts,
        last_error: message,
        next_attempt_at: new Date(now.getTime() + retryWait(attempts)),
        gave_up_at: attempts >= MAX_DELETE_ATTEMPTS ? now : null,
      };
      await this.prisma.storageDeletion.upsert({
        where: { key },
        update: data,
        create: { key, ...data },
      });
    } catch (recordError) {
      // The record itself failed: the log is the last place left to say so.
      this.logger.error(
        `A stored object could not be removed or recorded (${reason}): ${key} (${(recordError as Error)?.name ?? 'error'})`,
      );
    }
  }

  /** Tries the recorded keys that are due again. Two copies of the backend never take the same rows: a transaction-scoped advisory lock covers choosing them and moving their next try ahead. */
  async retryDue(): Promise<RemovalReport> {
    const now = this.now();
    const claimed = await this.prisma.$transaction(async (tx) => {
      const [row] = await tx.$queryRaw<
        { locked: boolean }[]
      >`SELECT pg_try_advisory_xact_lock(hashtext('axya:storage-retry')) AS locked`;
      if (!row?.locked) return [];
      const due = await tx.storageDeletion.findMany({
        where: { gave_up_at: null, next_attempt_at: { lte: now } },
        orderBy: { next_attempt_at: 'asc' },
        take: RETRY_BATCH,
        select: { key: true, reason: true },
      });
      if (due.length)
        await tx.storageDeletion.updateMany({
          where: { key: { in: due.map((entry) => entry.key) } },
          data: { next_attempt_at: new Date(now.getTime() + 10 * 60_000) },
        });
      return due;
    });
    const report: RemovalReport = { removed: 0, kept: 0, queued: 0 };
    for (const entry of claimed) {
      try {
        if (await this.referenced(entry.key)) {
          // A row points at it again (restored, or the key was reused): it is not ours to delete.
          await this.prisma.storageDeletion.deleteMany({
            where: { key: entry.key },
          });
          report.kept += 1;
          continue;
        }
        await this.removeObject(entry.key);
        await this.prisma.storageDeletion.deleteMany({
          where: { key: entry.key },
        });
        report.removed += 1;
      } catch (error) {
        await this.record(entry.key, entry.reason, error);
        report.queued += 1;
      }
    }
    return report;
  }
}
