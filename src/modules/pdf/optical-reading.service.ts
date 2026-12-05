/**
 * Reads scanned PDFs in the background, a few pages at a time, in order. A PDF with no text layer (pdf-reading.service.ts finds that out) is handed here: its pages are read from their pictures by the extraction service (optical-client.service.ts), a few in one request, and each request's pages are stored in pdf_pages the moment they come back, so the reader shows how far the read has got, a failure loses one request at most, and Retry goes on from the first page not stored. When every page is stored the passages are cut (pdf_chunks) exactly as for a PDF with a text layer, so search and citations work the same; mathematics stays TeX (optical-text.ts). The uploader's plan sets how many pages are read, as for any PDF, and the paper says so when that is fewer than it has.
 *
 * Safe with several copies of the backend, as the recordings worker is (modules/recordings/recording-worker.service.ts): a paper is claimed with one conditional update that takes it only when nobody holds it or its holder's lease has gone stale, the lease is renewed every minute while the work runs and checked before each request, and pages are stored with their page number unique, so even two copies that both think they hold a paper store each page once. A copy that stops part way simply stops renewing: after OPTICAL_LEASE_MS another copy's sweep (every SWEEP_MS, and whenever the chat's papers are listed) takes the paper and goes on. A paper in the trash is left alone until it is restored. At most two papers are read at a time by one copy.
 *
 * The extraction service gives no positions for the words it reads, so a citation into a scanned page opens the page and cannot mark the exact words on it.
 */
import {
  Injectable,
  Logger,
  OnApplicationShutdown,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';
import { chunkPages } from '../../ai/retrieval';
import { LiveEvents } from '../../yjs/live-events.service';
import { NotificationTriggers } from '../../notifications/notification-triggers.service';
import { OpticalClient, OpticalError } from './optical-client.service';
import { lettersIn, opticalText, pageRuns } from './optical-text';
import { passagesWritten } from '../../ai/embeddings/embedding-queue';

/** A lease not renewed for this long is taken as lost. */
export const OPTICAL_LEASE_MS = 3 * 60_000;
const RENEW_MS = 60_000;
const SWEEP_MS = 20_000;
const FIRST_SWEEP_MS = 7_000;
/** How many scans one copy reads at once. */
const CONCURRENT = 2;
/** Tries of one request in one run, and of a paper across runs, before it is reported as failed. */
export const REQUEST_TRIES = 3;
export const READ_TRIES = 12;
/** Rows written per insert. */
const BATCH = 500;
/** A scan with fewer letters and digits than this across its pages gave nothing to search or cite. */
const MIN_LETTERS = 20;

/** One sentence for each way reading a scan can fail. */
export const OPTICAL_FAILURES = {
  unavailable: 'Reading scans is unavailable right now. Try again in a while.',
  unreadable: 'This scan could not be opened to be read.',
  empty: 'No words could be read from this scan.',
  failed: 'This scan could not be read. Try again.',
} as const;

interface Held {
  id: string;
  chat_id: string;
  s3_key: string;
  optical_total: number;
  text_attempts: number;
  text_notice: string | null;
  total_pages: number | null;
}

@Injectable()
export class OpticalReadingService
  implements OnModuleInit, OnApplicationShutdown
{
  private readonly logger = new Logger(OpticalReadingService.name);
  /** This copy's name on the leases it holds. */
  readonly instance = randomUUID();
  private running = 0;
  private readonly queue: Array<() => void> = [];
  private readonly inFlight = new Map<string, Promise<void>>();
  private timer: NodeJS.Timeout | null = null;
  private stopping = false;
  /** The waits between tries of a request; none in a test run. */
  retryWaits = process.env.NODE_ENV === 'test' ? [0, 0] : [2_000, 8_000];
  now = () => new Date();

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly client: OpticalClient,
    @Optional() private readonly live?: LiveEvents,
    @Optional() private readonly notify?: NotificationTriggers,
  ) {}

  onModuleInit() {
    if (process.env.NODE_ENV === 'test') return;
    setTimeout(() => void this.sweep(), FIRST_SWEEP_MS).unref();
    this.timer = setInterval(() => void this.sweep(), SWEEP_MS);
    this.timer.unref();
  }

  onApplicationShutdown() {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
  }

  /** Hands a PDF that has no text layer to the optical read: it is marked as a scan with how many pages are to be read, the chat is told, and the read starts in the background. A scan read before keeps the pages it has (a retry, or a plan that now reads more), so only the pages still missing are read. */
  async begin(
    pdf: { id: string; chat_id: string },
    read: {
      totalPages: number;
      pages: number;
      pagesRead: number | null;
      notice: string | null;
    },
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      // trash: read under the reading service's own claim; a paper in the trash is marked and then left until it is restored.
      const before = await tx.pDF.findUnique({
        where: { id: pdf.id },
        select: { optical_total: true },
      });
      // `optical_total` is above zero only for a paper whose stored pages came from an optical read.
      if (!before?.optical_total) {
        await tx.pdfChunk.deleteMany({ where: { pdf_id: pdf.id } });
        await tx.pdfPage.deleteMany({ where: { pdf_id: pdf.id } });
      } else {
        // Pages past what is now to be read (a plan that reads fewer than before) are dropped.
        await tx.pdfPage.deleteMany({
          where: { pdf_id: pdf.id, page_number: { gt: read.pages } },
        });
      }
      const done = await tx.pdfPage.count({ where: { pdf_id: pdf.id } });
      // trash: marks the paper as a scan to be read, whatever its state; nothing a reader of the trash sees changes.
      await tx.pDF.update({
        where: { id: pdf.id },
        data: {
          text_source: 'optical',
          text_status: 'pending',
          text_error: null,
          total_pages: read.totalPages,
          optical_total: read.pages,
          optical_done: done,
          pages_read: read.pagesRead,
          text_notice: read.notice,
          // The tries of one optical read, counted afresh for each read asked for; the reading service's own claim counted the look for a text layer.
          text_attempts: 0,
          optical_claimed_at: null,
          optical_claimed_by: null,
        },
      });
      return done;
    });
    this.live?.paper(pdf.chat_id, pdf.id, 'progress', null, {
      text_status: 'pending',
      text_source: 'optical',
      total_pages: read.totalPages,
      optical_total: read.pages,
    });
    this.schedule(pdf.id);
  }

  /** Starts work on a scan in the background and returns at once; nothing happens when it is already being read here, held by another copy, or has nothing left to do. */
  schedule(pdfId: string): void {
    if (this.inFlight.has(pdfId) || this.stopping) return;
    const run = this.limited(async () => {
      const held = await this.claim(pdfId);
      if (held) await this.work(held);
    })
      .catch((error: unknown) =>
        this.logger.error(
          `Reading scan ${pdfId} stopped unexpectedly: ${(error as Error)?.name ?? 'error'}`,
        ),
      )
      .finally(() => this.inFlight.delete(pdfId));
    this.inFlight.set(pdfId, run);
  }

  /** Resolves when the read of this scan that is running in this copy ends (at once when none is). */
  async settled(pdfId: string): Promise<void> {
    await this.inFlight.get(pdfId);
  }

  /** Starts a read for each of these scans that is waiting and held by nobody (never started, or lost to a restart). */
  resumeIfLost(
    pdfs: Array<{
      id: string;
      text_status: string;
      text_source?: string | null;
      optical_claimed_at?: Date | null;
    }>,
  ): void {
    const stale = this.now().getTime() - OPTICAL_LEASE_MS;
    for (const pdf of pdfs) {
      if (pdf.text_source !== 'optical' || pdf.text_status !== 'pending')
        continue;
      if (pdf.optical_claimed_at && pdf.optical_claimed_at.getTime() > stale)
        continue;
      this.schedule(pdf.id);
    }
  }

  /** Finds the scans that are waiting (never started, or under a lease that has gone stale) and starts them. */
  async sweep(): Promise<number> {
    try {
      const stale = new Date(this.now().getTime() - OPTICAL_LEASE_MS);
      const waiting = await this.prisma.pDF.findMany({
        where: {
          text_source: 'optical',
          text_status: 'pending',
          deleted_at: null,
          OR: [
            { optical_claimed_at: null },
            { optical_claimed_at: { lt: stale } },
          ],
        },
        orderBy: { uploaded_at: 'asc' },
        select: { id: true },
        take: 10,
      });
      for (const { id } of waiting) this.schedule(id);
      return waiting.length;
    } catch (error) {
      this.logger.warn(
        `The scans sweep stopped: ${(error as Error)?.name ?? 'error'}`,
      );
      return 0;
    }
  }

  private limited(task: () => Promise<void>): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const start = () => {
        this.running += 1;
        task()
          .then(resolve, reject)
          .finally(() => {
            this.running -= 1;
            this.queue.shift()?.();
          });
      };
      if (this.running < CONCURRENT) start();
      else this.queue.push(start);
    });
  }

  /** Takes the scan for this copy when it is waiting and nobody holds it (or its holder's lease is stale); null otherwise. */
  private async claim(pdfId: string): Promise<Held | null> {
    const now = this.now();
    const stale = new Date(now.getTime() - OPTICAL_LEASE_MS);
    const { count } = await this.prisma.pDF.updateMany({
      where: {
        id: pdfId,
        text_source: 'optical',
        text_status: 'pending',
        deleted_at: null,
        OR: [
          { optical_claimed_at: null },
          { optical_claimed_at: { lt: stale } },
        ],
      },
      data: {
        optical_claimed_at: now,
        optical_claimed_by: this.instance,
        text_started_at: now,
        text_attempts: { increment: 1 },
      },
    });
    if (count === 0) return null;
    return this.prisma.pDF.findFirst({
      where: { id: pdfId, deleted_at: null },
      select: {
        id: true,
        chat_id: true,
        s3_key: true,
        optical_total: true,
        text_attempts: true,
        text_notice: true,
        total_pages: true,
      },
    });
  }

  /** Renews the lease; false when this copy no longer holds the scan (another took it, or it went to the trash), which stops the work. */
  private async holds(pdfId: string): Promise<boolean> {
    if (this.stopping) return false;
    const { count } = await this.prisma.pDF.updateMany({
      where: {
        id: pdfId,
        optical_claimed_by: this.instance,
        text_status: 'pending',
        deleted_at: null,
      },
      data: { optical_claimed_at: this.now() },
    });
    return count > 0;
  }

  private async release(pdfId: string): Promise<void> {
    // trash: lets go of the lease whatever the paper's state; it changes nothing a reader sees.
    await this.prisma.pDF
      .updateMany({
        where: { id: pdfId, optical_claimed_by: this.instance },
        data: { optical_claimed_at: null, optical_claimed_by: null },
      })
      .catch(() => undefined);
  }

  private url(held: Held): Promise<string> {
    return this.storage.generatePresignedViewUrl(held.s3_key, 3600);
  }

  private async work(held: Held): Promise<void> {
    const renew = setInterval(() => void this.holds(held.id), RENEW_MS);
    renew.unref();
    try {
      if (held.text_attempts > READ_TRIES) {
        await this.fail(held, OPTICAL_FAILURES.failed);
        return;
      }
      const stored = await this.prisma.pdfPage.findMany({
        where: { pdf_id: held.id },
        select: { page_number: true },
      });
      const runs = pageRuns(
        held.optical_total,
        stored.map((page) => page.page_number),
      );
      for (const run of runs) {
        if (!(await this.holds(held.id))) return;
        const failure = await this.readRun(held, run);
        if (failure) {
          await this.fail(
            held,
            failure.failure === 'unreadable'
              ? OPTICAL_FAILURES.unreadable
              : failure.failure === 'unavailable' || failure.failure === 'busy'
                ? OPTICAL_FAILURES.unavailable
                : OPTICAL_FAILURES.failed,
          );
          return;
        }
      }
      await this.finish(held);
    } catch (error) {
      this.logger.error(
        `Scan ${held.id}: ${(error as Error)?.name ?? 'error'}`,
      );
      await this.fail(held, OPTICAL_FAILURES.failed);
    } finally {
      clearInterval(renew);
      await this.release(held.id);
    }
  }

  /** Reads one run of pages, trying again after a failure that may pass, and stores what came back; null when the pages are stored, or why they are not. */
  private async readRun(
    held: Held,
    run: { first: number; last: number },
  ): Promise<OpticalError | null> {
    let failure: OpticalError | null = null;
    for (let attempt = 0; attempt < REQUEST_TRIES; attempt++) {
      try {
        const answer = await this.client.read(
          () => this.url(held),
          run.first,
          run.last,
        );
        const pages = new Map(
          answer.pages.map((page) => [page.page, opticalText(page.text)]),
        );
        // A page the service left out (past the end of the file as it counts them) is kept as an empty page, so the read does not ask for it again.
        const rows: Array<{
          pdf_id: string;
          page_number: number;
          text: string;
        }> = [];
        for (let page = run.first; page <= run.last; page++)
          rows.push({
            pdf_id: held.id,
            page_number: page,
            text: pages.get(page) ?? '',
          });
        await this.prisma.pdfPage.createMany({
          data: rows,
          skipDuplicates: true,
        });
        const done = await this.prisma.pdfPage.count({
          where: { pdf_id: held.id },
        });
        // trash: written under this copy's lease; a paper trashed meanwhile keeps what was read for a restore.
        await this.prisma.pDF.updateMany({
          where: { id: held.id },
          data: { optical_done: done, text_reader: answer.reader },
        });
        this.live?.paper(held.chat_id, held.id, 'progress', null, {
          text_status: 'pending',
          text_source: 'optical',
          optical_done: done,
          optical_total: held.optical_total,
        });
        return null;
      } catch (error) {
        failure =
          error instanceof OpticalError ? error : new OpticalError('failed');
        if (!(error instanceof OpticalError))
          this.logger.error(
            `Scan ${held.id}, pages ${run.first} to ${run.last}: ${(error as Error)?.name ?? 'error'}`,
          );
        // A file the service cannot open will not open a moment later.
        if (failure.failure === 'unreadable') break;
        const wait = this.retryWaits[attempt];
        if (wait === undefined) break;
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      }
    }
    return failure;
  }

  /** Cuts the stored pages into passages and marks the paper ready, in one transaction; a scan nothing could be read from fails instead. */
  private async finish(held: Held): Promise<void> {
    const pages = (
      await this.prisma.pdfPage.findMany({
        where: { pdf_id: held.id, page_number: { lte: held.optical_total } },
        select: { page_number: true, text: true },
        orderBy: { page_number: 'asc' },
      })
    ).map((row) => ({ page: row.page_number, text: row.text }));
    if (lettersIn(pages) < MIN_LETTERS) {
      await this.fail(held, OPTICAL_FAILURES.empty);
      return;
    }
    const chunks = chunkPages(pages);
    const ready = await this.prisma.$transaction(
      async (tx) => {
        const { count } = await tx.pDF.updateMany({
          where: {
            id: held.id,
            optical_claimed_by: this.instance,
            text_status: 'pending',
            deleted_at: null,
          },
          data: {
            text_status: 'ready',
            text_error: null,
            optical_done: pages.length,
            parsed_at: this.now(),
          },
        });
        if (count === 0) return false;
        await tx.pdfChunk.deleteMany({ where: { pdf_id: held.id } });
        for (let i = 0; i < chunks.length; i += BATCH)
          await tx.pdfChunk.createMany({
            data: chunks.slice(i, i + BATCH).map((c) => ({
              pdf_id: held.id,
              page_number: c.page,
              chunk_index: c.index,
              start: c.start,
              end: c.end,
              text: c.text,
              word_count: c.words,
            })),
          });
        return true;
      },
      { timeout: 120_000, maxWait: 20_000 },
    );
    if (!ready) return;
    passagesWritten();
    this.logger.log(`Read scan ${held.id}: ${pages.length} pages`);
    this.live?.paper(held.chat_id, held.id, 'ready', null, {
      text_status: 'ready',
      text_source: 'optical',
      total_pages: held.total_pages,
      text_notice: held.text_notice,
    });
    void this.notify?.paperRead({ pdfId: held.id, ok: true });
  }

  /** Marks the scan failed with a sentence for the person and tells the chat; the pages read so far are kept, so Retry goes on from them. */
  private async fail(held: Held, message: string): Promise<void> {
    const { count } = await this.prisma.pDF.updateMany({
      where: {
        id: held.id,
        optical_claimed_by: this.instance,
        text_status: 'pending',
        deleted_at: null,
      },
      data: { text_status: 'failed', text_error: message },
    });
    if (count === 0) return;
    this.live?.paper(held.chat_id, held.id, 'read-failed', null, {
      text_status: 'failed',
      text_source: 'optical',
      text_error: message,
    });
    void this.notify?.paperRead({ pdfId: held.id, ok: false });
  }
}
