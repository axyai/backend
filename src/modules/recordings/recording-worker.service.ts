/**
 * Before anything else, a browser's recording (WebM written as it happened, with no seek index and no length) is written again with both by the AI service and put back in place, so jumping far into a long lecture does not download everything before that point; a service without the tools for it, or a file it cannot read, leaves the recording as it is.
 *
 * Transcribes recordings in the background, a piece at a time, in order. A recording is cut into pieces of about five minutes (recording-limits.ts), each piece is one request to the speech service (media-client.service.ts), and each piece's words are stored as passages the moment it is done, so the transcript grows while it is transcribed, a failure loses one piece at most, and Retry goes on from the piece that failed. For a video, the stills are taken after the transcript is ready, a piece at a time.
 *
 * Safe with several copies of the backend, as the PDF reader is (pdf-reading.service.ts): a recording is claimed with one conditional update that takes it only when nobody holds it or its holder's lease has gone stale, the lease is renewed every minute while the work runs and checked before each piece, and a piece is marked done with a conditional update, so even two copies that both think they hold it store its passages once. A copy that stops part way (a restart, a crash) simply stops renewing: after LEASE_MS another copy's sweep (every SWEEP_MS, and whenever the chat's recordings are listed) takes the recording and goes on from the first piece not done. At most two recordings are worked on at a time by one copy.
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
import { PlanLimitsService } from '../../common/plan-limits.service';
import type { MonthlyMeasure } from '../../common/plan-limits';
import { LiveEvents } from '../../yjs/live-events.service';
import { NotificationTriggers } from '../../notifications/notification-triggers.service';
import { TrashService } from '../../trash/trash.service';
import { MediaClient, MediaError } from './media-client.service';
import { RecordingsService, isPlanRefusal } from './recordings.service';
import {
  DURATION_SLACK_MS,
  MAX_RECORDING_MS,
  lengthInWords,
  planPieces,
} from './recording-limits';
import { buildPassages } from './transcript';
import { passagesWritten } from '../../ai/embeddings/embedding-queue';

/** A lease not renewed for this long is taken as lost. */
export const LEASE_MS = 3 * 60_000;
const RENEW_MS = 60_000;
const SWEEP_MS = 20_000;
const FIRST_SWEEP_MS = 5_000;
/** How many recordings one copy works on at once. */
const CONCURRENT = 2;
/** Tries of one piece in one run, and of a recording across runs, before it is reported as failed. */
export const PIECE_TRIES = 3;
export const RECORDING_TRIES = 12;

/** One sentence for each way a recording can fail. */
export const FAILURES = {
  unavailable: 'Transcription is unavailable right now',
  unreadable: 'This file could not be read as audio or video',
  silent: 'This file has no sound to transcribe',
  stored: 'The stored file could not be opened',
  failed: 'This recording could not be transcribed',
} as const;

interface Held {
  id: string;
  chat_id: string;
  created_by: string;
  s3_key: string;
  kind: string;
  status: string;
  duration_ms: number;
  pieces_total: number;
  stills_status: string;
  seek_status: string;
  mime_type: string;
  attempts: number;
  usage_measure: string | null;
  usage_amount: number;
}

@Injectable()
export class RecordingWorker implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(RecordingWorker.name);
  /** This copy's name on the leases it holds. */
  readonly instance = randomUUID();
  private readonly plans: PlanLimitsService;
  private running = 0;
  private readonly queue: Array<() => void> = [];
  private readonly inFlight = new Map<string, Promise<void>>();
  private timer: NodeJS.Timeout | null = null;
  private stopping = false;
  /** The waits between tries of a piece; none in a test run. */
  retryWaits = process.env.NODE_ENV === 'test' ? [0, 0] : [2_000, 8_000];
  now = () => new Date();

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly media: MediaClient,
    private readonly recordings: RecordingsService,
    @Optional() plans?: PlanLimitsService,
    @Optional() private readonly live?: LiveEvents,
    @Optional() private readonly notify?: NotificationTriggers,
  ) {
    this.plans = plans ?? new PlanLimitsService(prisma);
    this.recordings.schedule = (id) => this.schedule(id);
  }

  onModuleInit() {
    // A recording moved to the trash before any of it was transcribed gives its count back; one restored goes on.
    TrashService.recordingHook = {
      trashed: async (id) => {
        const passages = await this.prisma.recordingPassage.count({
          where: { recording_id: id },
        });
        if (passages === 0) await this.recordings.giveBack(id);
      },
      restored: (id) => this.schedule(id),
    };
    if (process.env.NODE_ENV === 'test') return;
    setTimeout(() => void this.sweep(), FIRST_SWEEP_MS).unref();
    this.timer = setInterval(() => void this.sweep(), SWEEP_MS);
    this.timer.unref();
  }

  onApplicationShutdown() {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
  }

  /** Starts work on a recording in the background and returns at once; nothing happens when it is already being worked on here, held by another copy, or has nothing left to do. */
  schedule(recordingId: string): void {
    if (this.inFlight.has(recordingId) || this.stopping) return;
    const run = this.limited(async () => {
      const held = await this.claim(recordingId);
      if (held) await this.work(held);
    })
      .catch((error: unknown) =>
        this.logger.error(
          `Work on recording ${recordingId} stopped unexpectedly: ${(error as Error)?.name ?? 'error'}`,
        ),
      )
      .finally(() => this.inFlight.delete(recordingId));
    this.inFlight.set(recordingId, run);
  }

  /** Resolves when the work on this recording that is running in this copy ends (at once when none is). */
  async settled(recordingId: string): Promise<void> {
    await this.inFlight.get(recordingId);
  }

  /** Finds what is waiting (queued, or transcribing under a lease that has gone stale, a video still to take stills from, or a browser's recording still to be given its seek index) and starts it; removes recordings whose file never arrived. */
  async sweep(): Promise<number> {
    try {
      await this.recordings.discardStaleUploads(this.now());
      const stale = new Date(this.now().getTime() - LEASE_MS);
      const waiting = await this.prisma.recording.findMany({
        where: {
          deleted_at: null,
          AND: [
            {
              OR: [
                { status: { in: ['queued', 'transcribing'] } },
                { status: 'ready', stills_status: 'pending' },
                { status: { in: ['ready', 'failed'] }, seek_status: 'pending' },
              ],
            },
            { OR: [{ claimed_at: null }, { claimed_at: { lt: stale } }] },
          ],
        },
        orderBy: { created_at: 'asc' },
        select: { id: true },
        take: 10,
      });
      for (const { id } of waiting) this.schedule(id);
      return waiting.length;
    } catch (error) {
      this.logger.warn(
        `The recordings sweep stopped: ${(error as Error)?.name ?? 'error'}`,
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

  /** Takes the recording for this copy when it has work left and nobody holds it (or its holder's lease is stale); null otherwise. A recording in the trash is left alone until it is restored. */
  private async claim(recordingId: string): Promise<Held | null> {
    const now = this.now();
    const stale = new Date(now.getTime() - LEASE_MS);
    const { count } = await this.prisma.recording.updateMany({
      where: {
        id: recordingId,
        deleted_at: null,
        AND: [
          {
            OR: [
              { status: { in: ['queued', 'transcribing'] } },
              { status: 'ready', stills_status: 'pending' },
              { status: { in: ['ready', 'failed'] }, seek_status: 'pending' },
            ],
          },
          { OR: [{ claimed_at: null }, { claimed_at: { lt: stale } }] },
        ],
      },
      data: {
        claimed_at: now,
        claimed_by: this.instance,
        attempts: { increment: 1 },
      },
    });
    if (count === 0) return null;
    return this.prisma.recording.findFirst({
      where: { id: recordingId, deleted_at: null },
      select: {
        id: true,
        chat_id: true,
        created_by: true,
        s3_key: true,
        kind: true,
        status: true,
        duration_ms: true,
        pieces_total: true,
        stills_status: true,
        seek_status: true,
        mime_type: true,
        attempts: true,
        usage_measure: true,
        usage_amount: true,
      },
    });
  }

  /** Renews the lease; false when this copy no longer holds the recording (another took it, or it went to the trash), which stops the work. */
  private async holds(recordingId: string): Promise<boolean> {
    if (this.stopping) return false;
    const { count } = await this.prisma.recording.updateMany({
      where: { id: recordingId, claimed_by: this.instance, deleted_at: null },
      data: { claimed_at: this.now() },
    });
    return count > 0;
  }

  private async release(recordingId: string): Promise<void> {
    // trash: lets go of the lease whatever the recording's state; it changes nothing a reader sees.
    await this.prisma.recording
      .updateMany({
        where: { id: recordingId, claimed_by: this.instance },
        data: { claimed_at: null, claimed_by: null },
      })
      .catch(() => undefined);
  }

  private async work(held: Held): Promise<void> {
    const renew = setInterval(() => void this.holds(held.id), RENEW_MS);
    renew.unref();
    try {
      await this.makeSeekable(held);
      if (held.status === 'failed') return;
      if (held.status !== 'ready') {
        const done = await this.transcribe(held);
        if (!done) return;
      }
      if (held.kind === 'video') await this.takeStills(held);
    } catch (error) {
      this.logger.error(
        `Recording ${held.id}: ${(error as Error)?.name ?? 'error'}`,
      );
      await this.fail(held, FAILURES.failed);
    } finally {
      clearInterval(renew);
      await this.release(held.id);
    }
  }

  private url(held: Held): Promise<string> {
    return this.storage.generatePresignedViewUrl(held.s3_key, 3600);
  }

  /* ---------- The seek index ---------- */

  /** Has a browser's recording written again with a seek index and put back in place of the file it was read from. Done once: a service without ffmpeg, or a file it cannot read, leaves the recording as it is for good; a service that cannot be reached leaves it for the next sweep, a few times. Nothing here fails the recording: it plays and is transcribed either way. */
  private async makeSeekable(held: Held): Promise<void> {
    if (held.seek_status !== 'pending') return;
    const settle = async (status: 'ready' | 'unavailable', bytes = 0) => {
      const { count } = await this.prisma.recording.updateMany({
        where: { id: held.id, claimed_by: this.instance, deleted_at: null },
        data: {
          seek_status: status,
          ...(bytes > 0 ? { file_size: bytes } : {}),
        },
      });
      held.seek_status = status;
      // A player that holds the file as it was reads it again from where it is.
      if (count > 0 && status === 'ready')
        this.live?.recording(held.chat_id, held.id, 'seekable', null, {});
    };
    if (!this.media.reachable) return settle('unavailable');
    try {
      const answer = await this.media.seekable(
        await this.url(held),
        await this.storage.presignPut(held.s3_key, held.mime_type),
        held.mime_type,
      );
      await settle('ready', answer.bytes);
    } catch (error) {
      const failure = error instanceof MediaError ? error : null;
      if (!failure)
        this.logger.error(
          `Recording ${held.id}, seek index: ${(error as Error)?.name ?? 'error'}`,
        );
      if (
        failure?.code === 'media_tools_missing' ||
        failure?.failure === 'unreadable' ||
        held.attempts > RECORDING_TRIES
      )
        await settle('unavailable');
      // Left pending otherwise: the next run tries again.
    }
  }

  /* ---------- The words ---------- */

  /** True when the transcript is whole; false when the work stopped (the lease was lost, or the recording failed and says why). */
  private async transcribe(held: Held): Promise<boolean> {
    // trash: read under this copy's lease, which a recording in the trash never gets.
    const state = await this.prisma.recording.findUnique({
      where: { id: held.id },
      select: { attempts: true },
    });
    if ((state?.attempts ?? 0) > RECORDING_TRIES) {
      await this.fail(held, FAILURES.failed);
      return false;
    }
    // A count given back (the recording failed before, or sat in the trash) is taken again before more work is done.
    if (held.usage_amount <= 0 && !(await this.countAgain(held))) return false;
    if (held.pieces_total === 0 && !(await this.plan(held))) return false;
    await this.prisma.recording.updateMany({
      where: { id: held.id, claimed_by: this.instance, deleted_at: null },
      data: { status: 'transcribing', error: null },
    });
    const pieces = await this.prisma.recordingPiece.findMany({
      where: { recording_id: held.id, status: { not: 'done' } },
      orderBy: { piece_index: 'asc' },
    });
    const total = await this.prisma.recordingPiece.count({
      where: { recording_id: held.id },
    });
    for (const piece of pieces) {
      if (!(await this.holds(held.id))) return false;
      let failure: MediaError | null = null;
      for (let attempt = 0; attempt < PIECE_TRIES; attempt++) {
        try {
          const answer = await this.media.transcribe(
            () => this.url(held),
            piece.start_ms,
            piece.end_ms,
            total === 1,
          );
          const stored = await this.storePiece(
            held,
            piece.piece_index,
            buildPassages(answer.segments, piece.start_ms, piece.end_ms),
            answer.transcriber,
            answer.language,
          );
          this.live?.recording(held.chat_id, held.id, 'progress', null, {
            status: 'transcribing',
            pieces_done: stored,
            pieces_total: total,
          });
          failure = null;
          break;
        } catch (error) {
          failure =
            error instanceof MediaError ? error : new MediaError('failed');
          if (!(error instanceof MediaError))
            this.logger.error(
              `Recording ${held.id}, piece ${piece.piece_index}: ${(error as Error)?.name ?? 'error'}`,
            );
          // A file the service cannot read will not read better a moment later.
          if (failure.failure === 'unreadable') break;
          const wait = this.retryWaits[attempt];
          if (wait === undefined) break;
          if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        }
      }
      if (failure) {
        await this.prisma.recordingPiece.updateMany({
          where: { recording_id: held.id, piece_index: piece.piece_index },
          data: {
            status: 'failed',
            attempts: { increment: 1 },
            error: failure.code ?? failure.failure,
          },
        });
        await this.fail(
          held,
          failure.failure === 'unreadable'
            ? FAILURES.unreadable
            : failure.failure === 'unavailable' || failure.failure === 'busy'
              ? FAILURES.unavailable
              : FAILURES.failed,
        );
        return false;
      }
    }
    await this.finish(held);
    return true;
  }

  /** Takes the month's count again for a recording whose count was given back; false (and the recording failed with the plan's sentence) when the plan has none left. */
  private async countAgain(held: Held): Promise<boolean> {
    const measure = (held.usage_measure ??
      (held.kind === 'video'
        ? 'video_seconds'
        : 'audio_recordings')) as MonthlyMeasure;
    const amount =
      measure === 'video_seconds' ? Math.ceil(held.duration_ms / 1000) : 1;
    try {
      const ticket = await this.plans.take(held.created_by, measure, amount);
      await this.prisma.recording.updateMany({
        where: { id: held.id, claimed_by: this.instance, deleted_at: null },
        data: {
          usage_measure: ticket.measure,
          usage_period: ticket.period,
          usage_amount: ticket.amount,
        },
      });
      held.usage_amount = ticket.amount;
      return true;
    } catch (error) {
      if (!isPlanRefusal(error)) throw error;
      const body = error.getResponse() as { message?: string };
      await this.fail(held, body.message ?? FAILURES.failed, false);
      return false;
    }
  }

  /** Reads what the file is and cuts it into pieces. With no service to ask (outside production), the length the browser gave is used. False when the recording failed here. */
  private async plan(held: Held): Promise<boolean> {
    let durationMs = held.duration_ms;
    let cuts: number[] = [];
    let size: { width: number | null; height: number | null } | null = null;
    try {
      const probe = await this.media.probe(await this.url(held));
      if (!probe.hasAudio) {
        await this.fail(held, FAILURES.silent);
        return false;
      }
      if (probe.durationMs > 0) durationMs = probe.durationMs;
      cuts = probe.cuts;
      size = { width: probe.width, height: probe.height };
      if (held.kind === 'video' && !probe.hasVideo) held.stills_status = 'none';
    } catch (error) {
      const failure =
        error instanceof MediaError ? error.failure : ('failed' as const);
      if (failure === 'unreadable') {
        await this.fail(held, FAILURES.unreadable);
        return false;
      }
      // In production the file's own length decides what the plan is charged, so a service that cannot say fails the recording; elsewhere the browser's word is taken.
      if (this.media.production) {
        await this.fail(held, FAILURES.unavailable);
        return false;
      }
    }
    if (!(await this.recount(held, durationMs))) return false;
    // The longest a recording may be was checked against the length the browser said when it started; the file's own length is what is transcribed, so it is held to the same limit here (after the plan's own refusal for a video, which says more).
    if (durationMs > MAX_RECORDING_MS + DURATION_SLACK_MS) {
      await this.fail(
        held,
        `This recording is ${lengthInWords(durationMs)} long, and a recording can be up to ${lengthInWords(MAX_RECORDING_MS)}`,
      );
      return false;
    }
    const pieces = planPieces(durationMs, undefined, cuts);
    await this.prisma.recordingPiece.createMany({
      data: pieces.map((piece, index) => ({
        recording_id: held.id,
        piece_index: index,
        ...piece,
      })),
      skipDuplicates: true,
    });
    await this.prisma.recording.updateMany({
      where: { id: held.id, claimed_by: this.instance, deleted_at: null },
      data: {
        duration_ms: durationMs,
        pieces_total: pieces.length,
        stills_status: held.stills_status,
        ...(size ? size : {}),
      },
    });
    held.duration_ms = durationMs;
    held.pieces_total = pieces.length;
    return true;
  }

  /** A video is counted by its length, which the browser said before the file was read: once the file itself says, the difference is taken or given back. False (and the recording failed with the plan's sentence, its count given back) when the plan does not have the rest. */
  private async recount(held: Held, durationMs: number): Promise<boolean> {
    if (held.usage_measure !== 'video_seconds' || held.usage_amount <= 0)
      return true;
    const seconds = Math.ceil(durationMs / 1000);
    const more = seconds - held.usage_amount;
    if (more === 0) return true;
    // trash: read under this copy's lease, which a recording in the trash never gets.
    const row = await this.prisma.recording.findUnique({
      where: { id: held.id },
      select: { usage_period: true },
    });
    if (!row?.usage_period) return true;
    try {
      if (more > 0)
        await this.plans.take(held.created_by, 'video_seconds', more);
      else
        await this.plans.give({
          userId: held.created_by,
          measure: 'video_seconds',
          period: row.usage_period,
          amount: -more,
        });
    } catch (error) {
      if (!isPlanRefusal(error)) throw error;
      await this.fail(
        held,
        `This video is ${lengthInWords(durationMs)} long, more than your plan has left this month`,
      );
      return false;
    }
    await this.prisma.recording.updateMany({
      where: { id: held.id, claimed_by: this.instance, deleted_at: null },
      data: { usage_amount: seconds },
    });
    held.usage_amount = seconds;
    return true;
  }

  /** Stores one piece's passages after the ones already there and marks the piece done, in one transaction; a piece another copy finished first is left as it is. Returns how many pieces are done. */
  private async storePiece(
    held: Held,
    index: number,
    passages: ReturnType<typeof buildPassages>,
    transcriber: string,
    language: string | null,
  ): Promise<number> {
    const stored = await this.prisma.$transaction(async (tx) => {
      const marked = await tx.recordingPiece.updateMany({
        where: {
          recording_id: held.id,
          piece_index: index,
          status: { not: 'done' },
        },
        data: { status: 'done', error: null, attempts: { increment: 1 } },
      });
      if (marked.count > 0) {
        const before = await tx.recordingPassage.count({
          where: { recording_id: held.id },
        });
        if (passages.length)
          await tx.recordingPassage.createMany({
            data: passages.map((passage, offset) => ({
              recording_id: held.id,
              passage_index: before + offset,
              start_ms: passage.start_ms,
              end_ms: passage.end_ms,
              text: passage.text,
              speaker: passage.speaker,
              sentences: passage.sentences,
              word_count: passage.word_count,
            })),
          });
      }
      const done = await tx.recordingPiece.count({
        where: { recording_id: held.id, status: 'done' },
      });
      // trash: written under this copy's lease; a recording trashed meanwhile keeps what was transcribed for a restore.
      await tx.recording.updateMany({
        where: { id: held.id },
        data: {
          pieces_done: done,
          transcriber,
          ...(language ? { language } : {}),
        },
      });
      return done;
    });
    // The embeddings worker (when a provider is set) takes the new passages now rather than at its next sweep.
    if (passages.length) passagesWritten();
    return stored;
  }

  private async finish(held: Held): Promise<void> {
    const passages = await this.prisma.recordingPassage.count({
      where: { recording_id: held.id },
    });
    const { count } = await this.prisma.recording.updateMany({
      where: { id: held.id, claimed_by: this.instance, deleted_at: null },
      data: { status: 'ready', error: null, ready_at: this.now() },
    });
    if (count === 0) return;
    // Nothing was said in it, so nothing was transcribed: the count goes back.
    if (passages === 0) await this.recordings.giveBack(held.id);
    held.status = 'ready';
    this.logger.log(
      `Transcribed recording ${held.id}: ${held.pieces_total} pieces`,
    );
    this.live?.recording(held.chat_id, held.id, 'ready', null, {
      status: 'ready',
      pieces_done: held.pieces_total,
      pieces_total: held.pieces_total,
      duration_ms: held.duration_ms,
    });
    void this.notify?.recordingRead({ recordingId: held.id, ok: true });
  }

  /** Marks the recording failed with a sentence for the person, tells the chat, and gives the count back when nothing of it was transcribed (`giveBack` false keeps it as it is: the plan itself refused). */
  private async fail(
    held: Held,
    message: string,
    giveBack = true,
  ): Promise<void> {
    const { count } = await this.prisma.recording.updateMany({
      where: { id: held.id, claimed_by: this.instance, deleted_at: null },
      data: { status: 'failed', error: message },
    });
    if (count === 0) return;
    const passages = await this.prisma.recordingPassage.count({
      where: { recording_id: held.id },
    });
    if (giveBack && passages === 0) await this.recordings.giveBack(held.id);
    this.live?.recording(held.chat_id, held.id, 'failed', null, {
      status: 'failed',
      error: message,
    });
    void this.notify?.recordingRead({ recordingId: held.id, ok: false });
  }

  /* ---------- A video's stills ---------- */

  /** Takes the stills of each piece not done yet and keeps them in the bucket beside the video. A service without the tools to read frames leaves the video without stills, for good; one that cannot be reached leaves them for the next sweep. */
  private async takeStills(held: Held): Promise<void> {
    if (held.stills_status !== 'pending') return;
    const settle = async (status: 'ready' | 'unavailable') => {
      await this.prisma.recording.updateMany({
        where: { id: held.id, claimed_by: this.instance, deleted_at: null },
        data: { stills_status: status },
      });
      held.stills_status = status;
      this.live?.recording(held.chat_id, held.id, 'stills', null, {
        stills_status: status,
      });
    };
    if (!this.media.reachable) return settle('unavailable');
    const pieces = await this.prisma.recordingPiece.findMany({
      where: { recording_id: held.id, stills_done: false },
      orderBy: { piece_index: 'asc' },
    });
    for (const piece of pieces) {
      if (!(await this.holds(held.id))) return;
      try {
        const stills = await this.media.stills(
          await this.url(held),
          piece.start_ms,
          piece.end_ms,
        );
        for (const still of stills) {
          const key = `${held.s3_key}.stills/${String(still.atMs).padStart(9, '0')}.jpg`;
          await this.storage.uploadFile(key, still.jpeg, 'image/jpeg');
          await this.prisma.recordingStill.createMany({
            data: [
              {
                recording_id: held.id,
                at_ms: still.atMs,
                s3_key: key,
                width: still.width,
                height: still.height,
              },
            ],
            skipDuplicates: true,
          });
        }
        await this.prisma.recordingPiece.updateMany({
          where: { recording_id: held.id, piece_index: piece.piece_index },
          data: { stills_done: true },
        });
        if (stills.length)
          this.live?.recording(held.chat_id, held.id, 'stills', null, {
            stills_status: 'pending',
          });
      } catch (error) {
        const failure = error instanceof MediaError ? error : null;
        // No tools on the service, or a file it cannot read frames from: the video stays without stills.
        if (
          failure?.code === 'media_tools_missing' ||
          failure?.failure === 'unreadable'
        )
          return settle('unavailable');
        // trash: read under this copy's lease, which a recording in the trash never gets.
        const state = await this.prisma.recording.findUnique({
          where: { id: held.id },
          select: { attempts: true },
        });
        if ((state?.attempts ?? 0) > RECORDING_TRIES)
          return settle('unavailable');
        // Left pending: the next sweep tries again.
        return;
      }
    }
    await settle('ready');
  }
}
