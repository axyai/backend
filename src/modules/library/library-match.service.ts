import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationShutdown,
  Optional,
  OnModuleInit,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { cleanArxivId } from '../papers/identifiers';
import { PapersService } from '../papers/papers.service';
import { NotificationTriggers } from '../../notifications/notification-triggers.service';
import { catalogueData, lookupText } from './catalogue';

/** Time between two lookups: each asks five outside indexes, so imports are matched one paper at a time, slowly. */
export const MATCH_GAP_MS = 1_500;
/** Tries before a paper whose indexes keep failing is left with the details from the file. */
export const MATCH_ATTEMPTS = 5;
/** How long to wait before trying again after the indexes did not answer. */
const RETRY_AFTER_MS = 10 * 60_000;
const SWEEP_MS = 5 * 60_000;

const READ_ORDER = ['unread', 'reading', 'read'];

/**
 * Matches imported papers with the indexes in the background. An imported entry that names a DOI or an arXiv id is saved at once as a private row with the file's details and its identifier as `pending_key`; this service then looks the identifier up through paper search's lookup (the same code, caches, and polite limits as the route), one paper at a time with a gap between, writes the catalogue row from what the indexes said, and moves the library's item onto it. When the library already has that paper, the two items become one (notes joined, tags and folders combined, the star and the furthest reading state kept). An identifier no index knows keeps the file's details and says so; indexes that do not answer are tried again later, at most five times. Work survives a restart: what is pending is in the database, and a sweep picks it up.
 */
@Injectable()
export class LibraryMatchService
  implements OnModuleInit, OnApplicationShutdown
{
  private readonly logger = new Logger(LibraryMatchService.name);
  private running: Promise<void> | null = null;
  private again = false;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  /** Replaced in tests, so no test waits. */
  wait = (ms: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms).unref());
  now = () => new Date();

  constructor(
    private readonly prisma: PrismaService,
    private readonly papers: PapersService,
    /** Tells the importer when a library has nothing left to match (notifications/). */
    @Optional() private readonly notify?: NotificationTriggers,
  ) {}

  /** Libraries this run matched papers for, with when the run started, so each hears once when it has none left. */
  private readonly touched = new Map<string, Date>();

  onModuleInit() {
    // Tests run each step by hand; nothing in them should reach the indexes on a timer.
    if (process.env.NODE_ENV === 'test') return;
    this.timer = setInterval(() => this.kick(), SWEEP_MS);
    this.timer.unref();
    setTimeout(() => this.kick(), 15_000).unref();
  }

  onApplicationShutdown() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
  }

  /** Starts matching if it is not running; if it is, it looks for more when it finishes. */
  kick() {
    if (this.stopped) return;
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = this.drain()
      .catch((error: unknown) =>
        this.logger.warn(
          `Matching stopped: ${error instanceof Error ? error.message : 'unknown error'}`,
        ),
      )
      .finally(() => {
        this.running = null;
        if (this.again) {
          this.again = false;
          this.kick();
        }
      });
  }

  /** Resolves when the current run (if any) is over. */
  async idle() {
    while (this.running) await this.running;
  }

  private async drain() {
    for (;;) {
      if (this.stopped) return;
      const done = await this.step();
      if (!done) {
        for (const [libraryId, since] of this.touched)
          void this.notify?.libraryMatched({ libraryId, since });
        this.touched.clear();
        return;
      }
      await this.wait(MATCH_GAP_MS);
    }
  }

  /** Matches one pending paper. False when nothing is waiting. */
  async step(): Promise<boolean> {
    const retryBefore = new Date(this.now().getTime() - RETRY_AFTER_MS);
    const paper = await this.prisma.catalogPaper.findFirst({
      where: {
        origin: 'person',
        pending_key: { not: null },
        OR: [{ checked_at: null }, { checked_at: { lt: retryBefore } }],
      },
      orderBy: { created_at: 'asc' },
      select: {
        id: true,
        pending_key: true,
        match_attempts: true,
        library_id: true,
      },
    });
    if (!paper || !paper.pending_key) return false;
    if (paper.library_id && !this.touched.has(paper.library_id))
      this.touched.set(paper.library_id, this.now());
    const text = lookupText(paper.pending_key);
    if (!text) {
      await this.giveUp(
        paper.id,
        'That identifier cannot be looked up. The details from your file are kept.',
      );
      return true;
    }
    // The catalogue may know it already (someone saved it from search meanwhile): no outside call.
    let found = await this.prisma.catalogPaper.findUnique({
      where: { paper_key: paper.pending_key },
    });
    if (!found || found.origin !== 'index') {
      try {
        const { paper: result } = await this.papers.lookup(text);
        const data = catalogueData(result);
        found = await this.prisma.catalogPaper.upsert({
          where: { paper_key: data.paper_key },
          create: data,
          update: { ...data, arxiv_category: data.arxiv_category ?? undefined },
        });
      } catch (error) {
        if (
          error instanceof NotFoundException ||
          error instanceof BadRequestException
        ) {
          const label = paper.pending_key.startsWith('doi:')
            ? `the DOI ${paper.pending_key.slice(4)}`
            : `the arXiv id ${paper.pending_key.slice(6)}`;
          await this.giveUp(
            paper.id,
            `No paper index knows ${label}. The details from your file are kept.`,
          );
          return true;
        }
        const attempts = paper.match_attempts + 1;
        if (attempts >= MATCH_ATTEMPTS) {
          await this.giveUp(
            paper.id,
            'The paper indexes did not answer. The details from your file are kept.',
            attempts,
          );
        } else {
          await this.prisma.catalogPaper.update({
            where: { id: paper.id },
            data: { match_attempts: attempts, checked_at: this.now() },
          });
        }
        return true;
      }
    }
    await this.moveOnto(paper.id, found.id, found.arxiv_id);
    return true;
  }

  private async giveUp(paperId: string, message: string, attempts?: number) {
    await this.prisma.catalogPaper.update({
      where: { id: paperId },
      data: {
        pending_key: null,
        match_error: message,
        checked_at: this.now(),
        ...(attempts ? { match_attempts: attempts } : {}),
      },
    });
  }

  /** Moves the items on a private row onto the catalogue row, joining any the library already has, and deletes the private row. */
  async moveOnto(
    privateId: string,
    catalogueId: string,
    arxivId: string | null,
  ) {
    await this.prisma.$transaction(async (tx) => {
      const items = await tx.libraryItem.findMany({
        where: { paper_id: privateId },
        include: {
          folders: { select: { folder_id: true } },
          tags: { select: { tag_id: true } },
        },
      });
      for (const item of items) {
        const target = await tx.libraryItem.findFirst({
          where: {
            library_id: item.library_id,
            id: { not: item.id },
            OR: [
              { paper_id: catalogueId },
              ...(arxivId
                ? [{ paper: { arxiv_id: cleanArxivId(arxivId) } }]
                : []),
            ],
          },
        });
        if (!target) {
          await tx.libraryItem.update({
            where: { id: item.id },
            data: { paper_id: catalogueId },
          });
          continue;
        }
        const note = [target.note, item.note].filter((text): text is string =>
          Boolean(text && text.trim()),
        );
        await tx.libraryItem.update({
          where: { id: target.id },
          data: {
            note: note.length ? [...new Set(note)].join('\n\n') : null,
            starred: target.starred || item.starred,
            read_status:
              READ_ORDER[
                Math.max(
                  READ_ORDER.indexOf(target.read_status),
                  READ_ORDER.indexOf(item.read_status),
                )
              ] ?? target.read_status,
            pdf_id: target.pdf_id ?? item.pdf_id,
          },
        });
        await tx.libraryFolderItem.createMany({
          data: item.folders.map((link) => ({
            folder_id: link.folder_id,
            item_id: target.id,
          })),
          skipDuplicates: true,
        });
        await tx.libraryItemTag.createMany({
          data: item.tags.map((link) => ({
            tag_id: link.tag_id,
            item_id: target.id,
          })),
          skipDuplicates: true,
        });
        await tx.libraryItem.delete({ where: { id: item.id } });
      }
      await tx.catalogPaper.delete({ where: { id: privateId } });
    });
  }
}
