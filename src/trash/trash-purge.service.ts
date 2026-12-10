/**
 * Deletes for good what has been in the trash longer than TRASH_DAYS days, and retries the stored objects real deletion could not remove. It runs inside the backend on a timer (a minute after start, then every hour) and is safe with several copies of the backend: a run holds a transaction-scoped Postgres advisory lock (as yjs-persistence.service.ts does for a room) for as long as it works, so a second copy that wakes meanwhile finds the lock taken and skips its turn; and every deletion is a deleteMany, so even a run without the lock (reading the trash deletes what is past its time, as a backstop) finds nothing left to do. Tests run each step by hand.
 */
import {
  Injectable,
  Logger,
  OnApplicationShutdown,
  OnModuleInit,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { TrashService, type TrashKind } from './trash.service';
import { purgeDeletedMessages } from '../messages/messages.service';
import {
  StorageCleanupService,
  type RemovalReport,
} from './storage-cleanup.service';
import { recordWatch, TRASH_LAST_PURGE } from '../common/watch-records';

const EVERY_MS = 60 * 60_000;
const FIRST_AFTER_MS = 60_000;
/** Items of each kind one run deletes; the next run takes the rest. */
const BATCH = 100;

export interface PurgeReport {
  /** False when another copy held the lock and this run did nothing. */
  ran: boolean;
  deleted: Record<TrashKind, number>;
  /** Deleted messages past their 30 days, deleted for good. */
  messages: number;
  /** Upload addresses issued a day ago or more that were looked at; the objects of those never added are counted in `objects`. */
  uploads: number;
  stamped: number;
  objects: RemovalReport;
  retried: RemovalReport | null;
}

const emptyRemoval = (): RemovalReport => ({ removed: 0, kept: 0, queued: 0 });
const add = (into: RemovalReport, from: RemovalReport | null) => {
  if (!from) return;
  into.removed += from.removed;
  into.kept += from.kept;
  into.queued += from.queued;
};

@Injectable()
export class TrashPurgeService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(TrashPurgeService.name);
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<PurgeReport> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly trash: TrashService,
    private readonly cleanup: StorageCleanupService,
  ) {}

  onModuleInit() {
    if (process.env.NODE_ENV === 'test') return;
    setTimeout(() => void this.kick(), FIRST_AFTER_MS).unref();
    this.timer = setInterval(() => void this.kick(), EVERY_MS);
    this.timer.unref();
  }

  onApplicationShutdown() {
    if (this.timer) clearInterval(this.timer);
  }

  /** Starts a run unless one is already running in this copy. */
  kick(): Promise<PurgeReport> {
    this.running ??= this.runOnce()
      .catch((error: unknown) => {
        this.logger.warn(
          `The trash purge stopped: ${(error as Error)?.name ?? 'error'}`,
        );
        return {
          ran: false,
          deleted: { chat: 0, project: 0, panel: 0, paper: 0, recording: 0 },
          messages: 0,
          uploads: 0,
          stamped: 0,
          objects: emptyRemoval(),
          retried: null,
        };
      })
      .finally(() => {
        this.running = null;
      });
    return this.running;
  }

  /** One run: under the lock, delete for good what is due; then retry recorded objects (under their own lock). */
  async runOnce(): Promise<PurgeReport> {
    const report: PurgeReport = {
      ran: false,
      deleted: { chat: 0, project: 0, panel: 0, paper: 0, recording: 0 },
      messages: 0,
      uploads: 0,
      stamped: 0,
      objects: emptyRemoval(),
      retried: null,
    };
    await this.prisma.$transaction(
      async (tx) => {
        const [row] = await tx.$queryRaw<
          { locked: boolean }[]
        >`SELECT pg_try_advisory_xact_lock(hashtext('axya:trash-purge')) AS locked`;
        if (!row?.locked) return;
        report.ran = true;
        report.stamped = await this.trash.stampUnstamped();
        const due = await this.trash.due(BATCH);
        // Projects first: their chats, panels, papers, and recordings go with them, so they are not erased twice.
        const order: [TrashKind, { id: string }[]][] = [
          ['project', due.projects],
          ['chat', due.chats],
          ['panel', due.panels],
          ['paper', due.papers],
          ['recording', due.recordings],
        ];
        for (const [kind, rows] of order)
          for (const { id } of rows) {
            const removal = await this.trash.erase(kind, id, 'purge');
            if (removal) {
              report.deleted[kind] += 1;
              add(report.objects, removal);
            }
          }
        // Messages deleted from a thread more than TRASH_DAYS days ago, after the chats, so one in an erased chat is already gone.
        report.messages = await purgeDeletedMessages(this.prisma, BATCH * 5);
        // Files uploaded and never added: their addresses were issued a day ago or more, and no row points at them.
        const { looked, ...uploads } = await this.cleanup.sweepIssuedUploads(
          BATCH * 5,
        );
        report.uploads = looked;
        add(report.objects, uploads);
      },
      // The lock lasts as long as the transaction; the work itself runs on other connections.
      { timeout: 15 * 60_000, maxWait: 10_000 },
    );
    report.retried = await this.cleanup.retryDue();
    const total = Object.values(report.deleted).reduce((a, b) => a + b, 0);
    // What this run did, for the operators' Operations page; only the copy that held the lock writes it.
    if (report.ran)
      await recordWatch(this.prisma, TRASH_LAST_PURGE, {
        at: new Date().toISOString(),
        deleted: report.deleted,
        messages: report.messages,
        uploads: report.uploads,
        removed: report.objects.removed + report.retried.removed,
        kept: report.objects.kept + report.retried.kept,
        queued: report.objects.queued + report.retried.queued,
      });
    if (
      total ||
      report.messages ||
      report.retried.removed ||
      report.retried.queued
    )
      this.logger.log(
        `Trash purge: ${total} items and ${report.messages} messages deleted for good, ${report.objects.removed + report.retried.removed} stored objects removed, ${report.objects.queued + report.retried.queued} recorded to be tried again.`,
      );
    return report;
  }
}
