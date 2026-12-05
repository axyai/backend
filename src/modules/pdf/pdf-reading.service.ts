/**
 * A PDF with no text layer (a scan) is not a failure: it is handed to the optical read (optical-reading.service.ts), which reads its pages from their pictures a few at a time and stores them the same way; it stays pending, with its progress, until that ends. A scan being read optically is never claimed here.
 *
 * Keeps each PDF's text read: after a PDF is recorded (uploaded, or fetched from arXiv or a DOI), its text is read page by page in the background (pdf-text.ts), stored in pdf_pages, cut into passages for retrieval (pdf_chunks), and its state set on the PDF: pending while queued or reading, ready, or failed with a sentence for the person. Reading never holds up a request. A read is claimed with one conditional update, so two requests never read the same PDF at once, and a read that was lost (the server restarted part way) is started again when the PDF is next listed. At most two PDFs are read at a time.
 */
import { Injectable, Logger, Optional } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';
import { chunkPages } from '../../ai/retrieval';
import { PdfTextError, readPdfText, type PdfDocumentInfo } from './pdf-text';
import { PlanLimitsService } from '../../common/plan-limits.service';
import { sizeInWords } from '../../common/plan-limits';
import { LiveEvents } from '../../yjs/live-events.service';
import { NotificationTriggers } from '../../notifications/notification-triggers.service';
import { OpticalReadingService } from './optical-reading.service';
import { passagesWritten } from '../../ai/embeddings/embedding-queue';

/** A pending read older than this is taken as lost and may be claimed again. */
export const STALE_READ_MS = 10 * 60_000;
/** How many PDFs are read at once on this server. */
const CONCURRENT_READS = 2;
/** Rows written per insert. */
const BATCH = 500;

export type PdfTextState = 'pending' | 'ready' | 'failed';

type ReadingLimits = Awaited<ReturnType<PlanLimitsService['readingLimits']>>;

/** The sentence for a PDF longer than is read from it (the plan's page limit, or the most Axya reads from any PDF): how many pages it has and how many were read. The file is kept either way. */
export function pagesNotice(
  limits: ReadingLimits,
  totalPages: number,
  read: number,
): string {
  return limits.pages.ceiling
    ? `This PDF has ${totalPages.toLocaleString('en-US')} pages, and Axya reads up to ${limits.pages.limit.toLocaleString('en-US')} pages of a PDF, so it read the first ${read.toLocaleString('en-US')}.`
    : `This PDF has ${totalPages.toLocaleString('en-US')} pages, and the ${limits.plan} plan reads up to ${limits.pages.limit.toLocaleString('en-US')} ${limits.pages.limit === 1 ? 'page' : 'pages'} of a PDF, so Axya read the first ${read === 1 ? 'page' : read.toLocaleString('en-US')}. The file is kept: upgrade, then choose Retry to read all of it.`;
}

@Injectable()
export class PdfReadingService {
  private readonly logger = new Logger(PdfReadingService.name);
  private running = 0;
  private readonly queue: Array<() => void> = [];
  /** Reads in progress on this server, by PDF id, so a test or a caller can wait for one. */
  private readonly inFlight = new Map<string, Promise<void>>();

  /** The uploader's plan sets how much of a PDF is read (common/plan-limits.service.ts). */
  private readonly plans: PlanLimitsService;

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    @Optional() plans?: PlanLimitsService,
    @Optional() private readonly live?: LiveEvents,
    /** Tells whoever brought the paper in that it was read, or could not be (notifications/). */
    @Optional() private readonly notify?: NotificationTriggers,
    /** Reads a PDF that has no text layer from its pictures (optical-reading.service.ts); without it (a test, a script) such a PDF fails as unreadable. */
    @Optional() private readonly optical?: OpticalReadingService,
  ) {
    this.plans = plans ?? new PlanLimitsService(prisma);
  }

  /** Starts reading in the background and returns at once. `force` reads a PDF again even when it is ready or failed (Retry). */
  schedule(
    pdfId: string,
    options: { force?: boolean; bytes?: Buffer } = {},
  ): void {
    if (this.inFlight.has(pdfId)) return;
    const run = this.claim(pdfId, options.force ?? false)
      .then((claimed) =>
        claimed
          ? this.limited(() => this.read(pdfId, options.bytes))
          : undefined,
      )
      .catch((error: unknown) =>
        this.logger.error(
          `Reading PDF ${pdfId} failed unexpectedly: ${(error as Error)?.message}`,
        ),
      )
      .finally(() => this.inFlight.delete(pdfId));
    this.inFlight.set(pdfId, run);
  }

  /** Resolves when the read of this PDF that is running on this server ends (at once when none is). */
  async settled(pdfId: string): Promise<void> {
    await this.inFlight.get(pdfId);
  }

  /** Starts a read for each of these PDFs that is pending and not being read (never started, or lost to a restart). */
  resumeIfLost(
    pdfs: Array<{
      id: string;
      text_status: string;
      text_started_at: Date | null;
      text_source?: string | null;
      optical_claimed_at?: Date | null;
    }>,
  ): void {
    const stale = Date.now() - STALE_READ_MS;
    // A scan being read optically has its own lease and its own worker.
    this.optical?.resumeIfLost(pdfs);
    for (const pdf of pdfs) {
      if (pdf.text_source === 'optical') continue;
      if (pdf.text_status !== 'pending' || this.inFlight.has(pdf.id)) continue;
      if (pdf.text_started_at && pdf.text_started_at.getTime() > stale)
        continue;
      this.schedule(pdf.id);
    }
  }

  /** Marks the PDF pending and started now, only when no other read holds it; true when this one may read. */
  private async claim(pdfId: string, force: boolean): Promise<boolean> {
    const stale = new Date(Date.now() - STALE_READ_MS);
    const { count } = await this.prisma.pDF.updateMany({
      where: {
        id: pdfId,
        // A scan the optical read is working on (or waiting to) is that worker's to hold.
        NOT: { text_source: 'optical', text_status: 'pending' },
        OR: force
          ? [
              { text_status: { in: ['ready', 'failed'] } },
              { text_started_at: null },
              { text_started_at: { lt: stale } },
            ]
          : [
              { text_status: 'pending', text_started_at: null },
              { text_status: 'pending', text_started_at: { lt: stale } },
            ],
      },
      data: {
        text_status: 'pending',
        text_error: null,
        // While this read looks for a text layer the paper is not the optical worker's, even when it was read as a scan before.
        text_source: 'layer',
        text_started_at: new Date(),
        text_attempts: { increment: 1 },
      },
    });
    return count > 0;
  }

  private limited(task: () => Promise<void>): Promise<void> {
    return new Promise<void>((resolve) => {
      const start = () => {
        this.running += 1;
        task()
          .catch(() => undefined)
          .finally(() => {
            this.running -= 1;
            this.queue.shift()?.();
            resolve();
          });
      };
      if (this.running < CONCURRENT_READS) start();
      else this.queue.push(start);
    });
  }

  /** Reads one PDF and stores what it found, or its failure. The uploader's plan sets the largest file read and the most pages: a file over the size is kept and not read, and a longer PDF is kept with its first pages read, each with a sentence saying so. */
  private async read(pdfId: string, given?: Buffer): Promise<void> {
    const pdf = await this.prisma.pDF.findUnique({
      where: { id: pdfId },
      select: {
        id: true,
        chat_id: true,
        s3_key: true,
        file_size: true,
        uploaded_by: true,
      },
    });
    if (!pdf) return;
    try {
      const limits = await this.plans.readingLimits(pdf.uploaded_by);
      const tooLarge = (bytes: number) =>
        new PdfTextError(
          limits.bytes.ceiling
            ? `This PDF is ${sizeInWords(bytes)}, and Axya reads files of up to ${sizeInWords(limits.bytes.limit)}, so its text was not read. The file is kept.`
            : `This PDF is ${sizeInWords(bytes)}, and the ${limits.plan} plan reads files of up to ${sizeInWords(limits.bytes.limit)}, so its text was not read. The file is kept: upgrade, then choose Retry to read it.`,
          'too_large',
        );
      if (pdf.file_size > limits.bytes.limit) throw tooLarge(pdf.file_size);
      let bytes = given;
      if (!bytes) {
        try {
          bytes = await this.storage.downloadFile(pdf.s3_key);
        } catch {
          throw new PdfTextError(
            'The stored file could not be opened. Try again in a moment.',
            'failed',
          );
        }
      }
      if (bytes.length > limits.bytes.limit) throw tooLarge(bytes.length);
      const text = await readPdfText(bytes, {
        maxPages: limits.pages.limit,
        partial: true,
      });
      const read = text.pages.length;
      const notice = text.truncated
        ? pagesNotice(limits, text.totalPages, read)
        : null;
      await this.store(pdfId, text.totalPages, text.pages, {
        pagesRead: text.truncated ? read : null,
        notice,
        document: text.document ?? null,
      });
      this.logger.log(`Read PDF ${pdfId}: ${text.totalPages} pages`);
      // Everyone with the chat open sees the paper become ready without reloading.
      this.live?.paper(pdf.chat_id, pdfId, 'ready', null, {
        text_status: 'ready',
        total_pages: text.totalPages,
        text_notice: notice,
      });
      void this.notify?.paperRead({ pdfId, ok: true });
    } catch (error) {
      // No text layer: a scan. Its pages are read from their pictures instead, up to the same number of pages the plan reads of any PDF.
      if (
        this.optical &&
        error instanceof PdfTextError &&
        error.code === 'no_text_layer' &&
        error.totalPages
      ) {
        try {
          const limits = await this.plans.readingLimits(pdf.uploaded_by);
          const pages = Math.min(error.totalPages, limits.pages.limit);
          const truncated = pages < error.totalPages;
          await this.optical.begin(pdf, {
            totalPages: error.totalPages,
            pages,
            pagesRead: truncated ? pages : null,
            notice: truncated
              ? pagesNotice(limits, error.totalPages, pages)
              : null,
          });
          return;
        } catch (handover) {
          this.logger.error(
            `Handing PDF ${pdfId} to the optical read: ${(handover as Error)?.name ?? 'error'}`,
          );
        }
      }
      const message =
        error instanceof PdfTextError
          ? error.message
          : 'This PDF could not be read. Try again.';
      if (!(error instanceof PdfTextError))
        this.logger.error(`Reading PDF ${pdfId}: ${(error as Error)?.message}`);
      const stored = await this.prisma.pDF
        .update({
          where: { id: pdfId },
          data: { text_status: 'failed', text_error: message },
        })
        .then(
          () => true,
          () => false,
        );
      if (stored)
        this.live?.paper(pdf.chat_id, pdfId, 'read-failed', null, {
          text_status: 'failed',
          text_error: message,
        });
      if (stored) void this.notify?.paperRead({ pdfId, ok: false });
    }
  }

  /** Replaces the PDF's pages and passages in one transaction and marks it ready. */
  private async store(
    pdfId: string,
    totalPages: number,
    pages: Array<{ page: number; text: string }>,
    partial: {
      pagesRead: number | null;
      notice: string | null;
      document?: PdfDocumentInfo | null;
    } = {
      pagesRead: null,
      notice: null,
    },
  ): Promise<void> {
    const chunks = chunkPages(pages);
    await this.prisma.$transaction(
      async (tx) => {
        await tx.pdfChunk.deleteMany({ where: { pdf_id: pdfId } });
        await tx.pdfPage.deleteMany({ where: { pdf_id: pdfId } });
        for (let i = 0; i < pages.length; i += BATCH)
          await tx.pdfPage.createMany({
            data: pages.slice(i, i + BATCH).map((p) => ({
              pdf_id: pdfId,
              page_number: p.page,
              text: p.text,
            })),
          });
        for (let i = 0; i < chunks.length; i += BATCH)
          await tx.pdfChunk.createMany({
            data: chunks.slice(i, i + BATCH).map((c) => ({
              pdf_id: pdfId,
              page_number: c.page,
              chunk_index: c.index,
              start: c.start,
              end: c.end,
              text: c.text,
              word_count: c.words,
            })),
          });
        await tx.pDF.update({
          where: { id: pdfId },
          data: {
            text_status: 'ready',
            text_error: null,
            text_source: 'layer',
            text_reader: null,
            optical_total: 0,
            optical_done: 0,
            pages_read: partial.pagesRead,
            text_notice: partial.notice,
            total_pages: totalPages,
            parsed_at: new Date(),
            // The file's own title and authors, for saving it to a library; kept in the PDF's JSON column for what was read from the file (pdf.service.ts's older parse wrote sections there, which nothing reads now).
            ...(partial.document
              ? { sections: { document: { ...partial.document } } }
              : {}),
          },
        });
      },
      { timeout: 120_000, maxWait: 20_000 },
    );
    // The embeddings worker (when a provider is set) takes the new passages now rather than at its next sweep.
    passagesWritten();
  }
}
