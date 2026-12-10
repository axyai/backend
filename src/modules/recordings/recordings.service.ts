/**
 * A chat's recordings: a lecture, a seminar, or a talk recorded in the browser or uploaded as an audio or video file, kept in the bucket, transcribed in the background (recording-worker.service.ts), read back as timed paragraphs, and cited by the assistant like a paper's passages (ai/retrieval-store.ts).
 *
 * Bringing one in takes two requests, so the plan can refuse before a byte moves: `start` checks the file's kind, length, and size against the plan, takes the month's count (one audio recording, or the video's seconds), and answers with an address to PUT the file at; `uploaded` checks the file that arrived (its size and its first bytes) and queues it. A recording whose file never arrives is removed after two hours and its count given back. Nothing of the audio or the transcript is logged.
 */
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  PayloadTooLargeException,
  ServiceUnavailableException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';
import {
  assertChatAccess,
  assertRecordingAccess,
  chatAccessAllows,
  RECORDING_NOT_FOUND,
} from '../../common/access/chat-access';
import { LIVE_RECORDING } from '../../common/access/trash';
import { PlanLimitsService } from '../../common/plan-limits.service';
import type { MonthlyMeasure } from '../../common/plan-limits';
import { LiveEvents } from '../../yjs/live-events.service';
import { StorageCleanupService } from '../../trash/storage-cleanup.service';
import type { Prisma } from '../../../generated/prisma/client';
import {
  DURATION_SLACK_MS,
  MAX_RECORDING_MS,
  MAX_TITLE,
  MIN_RECORDING_MS,
  NOT_MEDIA,
  bytesMatch,
  cleanPeaks,
  lengthInWords,
  mediaType,
  titleFromFileName,
  type RecordingSource,
} from './recording-limits';
import type { StoredSentence } from './transcript';

/** How long a signed address to play a recording or show a still lasts: long enough for a lecture played through with pauses. */
export const MEDIA_URL_SECONDS = 6 * 3600;
/** A recording whose file has not arrived after this long is removed. */
export const UPLOAD_GRACE_MS = 2 * 3_600_000;
/** How long the address to upload a recording's file stays usable: the upload must start within it. */
export const UPLOAD_URL_SECONDS = 15 * 60;

export interface StartRecording {
  chat_id: string;
  file_name: string;
  mime_type: string;
  file_size: number;
  duration_ms: number;
  source: RecordingSource;
  title?: string;
  peaks?: number[];
}

const CREATOR = {
  select: { id: true, username: true, full_name: true, avatar_url: true },
} as const;

const ROW = {
  id: true,
  chat_id: true,
  created_by: true,
  title: true,
  kind: true,
  source: true,
  s3_key: true,
  mime_type: true,
  file_size: true,
  duration_ms: true,
  width: true,
  height: true,
  status: true,
  error: true,
  pieces_total: true,
  pieces_done: true,
  transcriber: true,
  language: true,
  stills_status: true,
  peaks: true,
  created_at: true,
  ready_at: true,
  creator: CREATOR,
} satisfies Prisma.RecordingSelect;

type Row = Prisma.RecordingGetPayload<{ select: typeof ROW }>;

/** A recording as the page reads it; the key in the bucket stays on the server. */
export type RecordingView = Omit<Row, 's3_key' | 'peaks'> & {
  peaks: number[] | null;
  /** A signed address to play it from, good for MEDIA_URL_SECONDS; null while its file is on the way or when storage is not set up. */
  media_url: string | null;
};

@Injectable()
export class RecordingsService {
  private readonly logger = new Logger(RecordingsService.name);
  private readonly plans: PlanLimitsService;
  /** Starts the background work for a recording; the worker binds itself here, so this service does not import it. */
  schedule: (recordingId: string) => void = () => undefined;

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    @Optional() plans?: PlanLimitsService,
    @Optional() private readonly live?: LiveEvents,
    @Optional() private readonly cleanup?: StorageCleanupService,
  ) {
    this.plans = plans ?? new PlanLimitsService(prisma);
  }

  /* ---------- Reading ---------- */

  /** A row as the page reads it: exactly these fields, whatever else was read with it. */
  async view(row: Row): Promise<RecordingView> {
    let media_url: string | null = null;
    if (row.status !== 'uploading' && this.storage.configured)
      media_url = await this.storage
        .generatePresignedViewUrl(row.s3_key, MEDIA_URL_SECONDS)
        .catch(() => null);
    return {
      id: row.id,
      chat_id: row.chat_id,
      created_by: row.created_by,
      title: row.title,
      kind: row.kind,
      source: row.source,
      mime_type: row.mime_type,
      file_size: row.file_size,
      duration_ms: row.duration_ms,
      width: row.width,
      height: row.height,
      status: row.status,
      error: row.error,
      pieces_total: row.pieces_total,
      pieces_done: row.pieces_done,
      transcriber: row.transcriber,
      language: row.language,
      stills_status: row.stills_status,
      peaks: Array.isArray(row.peaks) ? (row.peaks as number[]) : null,
      created_at: row.created_at,
      ready_at: row.ready_at,
      creator: row.creator,
      media_url,
    };
  }

  /** The chat's recordings, newest first, with whether the person may add to them. One whose file is still on its way is left out: its page shows it from the upload itself. */
  async list(userId: string, chatId: string) {
    const access = await assertChatAccess(this.prisma, userId, chatId, 'read');
    const rows = await this.prisma.recording.findMany({
      where: {
        chat_id: chatId,
        ...LIVE_RECORDING,
        status: { not: 'uploading' },
      },
      orderBy: { created_at: 'desc' },
      select: ROW,
    });
    // One that was waiting when the server restarted goes on now rather than at the next sweep.
    for (const row of rows)
      if (row.status === 'queued' || row.status === 'transcribing')
        this.schedule(row.id);
    return {
      recordings: await Promise.all(rows.map((row) => this.view(row))),
      can_edit: chatAccessAllows(access, 'write'),
    };
  }

  async get(userId: string, id: string): Promise<RecordingView> {
    await assertRecordingAccess(this.prisma, userId, id, 'read');
    return this.view(await this.row(id));
  }

  private async row(id: string): Promise<Row> {
    const row = await this.prisma.recording.findFirst({
      where: { id, ...LIVE_RECORDING },
      select: ROW,
    });
    if (!row) throw new NotFoundException(RECORDING_NOT_FOUND);
    return row;
  }

  /** The transcript as far as it has got: its paragraphs in order with their sentences' times, and a video's stills with signed addresses. */
  async transcript(userId: string, id: string) {
    await assertRecordingAccess(this.prisma, userId, id, 'read');
    const recording = await this.prisma.recording.findFirst({
      where: { id, ...LIVE_RECORDING },
      select: {
        id: true,
        status: true,
        transcriber: true,
        language: true,
        duration_ms: true,
        pieces_done: true,
        pieces_total: true,
        stills_status: true,
        passages: {
          orderBy: { passage_index: 'asc' },
          select: {
            passage_index: true,
            start_ms: true,
            end_ms: true,
            text: true,
            speaker: true,
            sentences: true,
          },
        },
        stills: {
          orderBy: { at_ms: 'asc' },
          select: { at_ms: true, s3_key: true, width: true, height: true },
        },
      },
    });
    if (!recording) throw new NotFoundException(RECORDING_NOT_FOUND);
    const { passages, stills, ...state } = recording;
    return {
      ...state,
      passages: passages.map((p) => ({
        index: p.passage_index,
        start_ms: p.start_ms,
        end_ms: p.end_ms,
        text: p.text,
        speaker: p.speaker,
        sentences: (Array.isArray(p.sentences)
          ? (p.sentences as unknown as StoredSentence[])
          : []
        ).map((s) => ({ start_ms: s.s, end_ms: s.e, text: s.t })),
      })),
      stills: this.storage.configured
        ? await Promise.all(
            stills.map(async (still) => ({
              at_ms: still.at_ms,
              width: still.width,
              height: still.height,
              url: await this.storage
                .generatePresignedViewUrl(still.s3_key, MEDIA_URL_SECONDS)
                .catch(() => null),
            })),
          )
        : [],
    };
  }

  /* ---------- Bringing one in ---------- */

  /** Checks the file against what a recording may be and against the plan, takes the month's count, and answers with the recording (uploading) and the address to PUT its file at. */
  async start(userId: string, input: StartRecording) {
    await assertChatAccess(this.prisma, userId, input.chat_id, 'write');
    const media = mediaType(input.mime_type);
    if (!media) throw new UnsupportedMediaTypeException(NOT_MEDIA);
    if (input.duration_ms < MIN_RECORDING_MS)
      throw new BadRequestException('That is too short to transcribe');
    if (input.duration_ms > MAX_RECORDING_MS + DURATION_SLACK_MS)
      throw new PayloadTooLargeException(
        `A recording can be up to ${lengthInWords(MAX_RECORDING_MS)} long`,
      );
    if (!this.storage.configured)
      throw new ServiceUnavailableException(
        'File storage is not set up on this server, so recordings cannot be added right now.',
      );
    // The plan's largest file, then the month's count: one audio recording, or the video's length in seconds.
    await this.plans.assertFileSize(userId, input.file_size);
    await this.storage.ensureRoom(userId, {}, input.file_size);
    const measure: MonthlyMeasure =
      media.kind === 'video' ? 'video_seconds' : 'audio_recordings';
    const amount =
      media.kind === 'video' ? Math.ceil(input.duration_ms / 1000) : 1;
    const ticket = await this.plans.take(userId, measure, amount);
    try {
      const title = (
        input.title?.replace(/\s+/g, ' ').trim() ||
        titleFromFileName(input.file_name)
      ).slice(0, MAX_TITLE);
      const row = await this.prisma.recording.create({
        data: {
          chat_id: input.chat_id,
          created_by: userId,
          title,
          kind: media.kind,
          source: input.source,
          s3_key: this.storage.recordingKey(
            userId,
            input.chat_id,
            `recording.${media.extension}`,
          ),
          mime_type: media.type,
          file_size: input.file_size,
          duration_ms: Math.min(input.duration_ms, MAX_RECORDING_MS),
          status: 'uploading',
          stills_status: media.kind === 'video' ? 'pending' : 'none',
          // A browser's recording is WebM with no seek index: the worker has it written again with one before it is transcribed.
          seek_status:
            input.source === 'recorded' && media.type.endsWith('/webm')
              ? 'pending'
              : 'none',
          peaks: cleanPeaks(input.peaks) ?? undefined,
          usage_measure: ticket.measure,
          usage_period: ticket.period,
          usage_amount: ticket.amount,
        },
        select: ROW,
      });
      return {
        recording: await this.view(row),
        // Signed for the size declared (and checked against the plan above) and for a quarter of an hour: the browser starts the upload at once, and the address cannot later put a different-sized file in place of the one `uploaded` checked.
        upload_url: await this.storage.presignPut(row.s3_key, media.type, {
          bytes: input.file_size,
          seconds: UPLOAD_URL_SECONDS,
        }),
        upload_type: media.type,
      };
    } catch (error) {
      await this.plans.give(ticket).catch(() => undefined);
      throw error;
    }
  }

  /** The file is in the bucket: it is checked (there, no larger than the plan uploads, and the kind of file it said it was) and queued to be transcribed. A file that fails a check is removed with its recording, and the count is given back. */
  async uploaded(userId: string, id: string): Promise<RecordingView> {
    const { row } = await assertRecordingAccess(
      this.prisma,
      userId,
      id,
      'write',
    );
    if (row.created_by !== userId)
      throw new ForbiddenException(
        'Only the person who added this recording can finish its upload.',
      );
    const recording = await this.prisma.recording.findFirst({
      where: { id, ...LIVE_RECORDING },
      select: ROW,
    });
    if (!recording) throw new NotFoundException(RECORDING_NOT_FOUND);
    if (recording.status !== 'uploading') return this.view(recording);
    const refuse = async (error: HttpException): Promise<never> => {
      await this.discard(id);
      throw error;
    };
    const size = await this.storage.objectSize(recording.s3_key);
    if (size === null || size === 0)
      throw new BadRequestException(
        'The file did not arrive. Try the upload again.',
      );
    // The file as it arrived, against the plan's largest file: the size the page declared is not what decides.
    await this.plans
      .assertFileSize(userId, size)
      .catch((error: HttpException) => refuse(error));
    const head = await this.storage.headBytes(recording.s3_key, 16);
    if (!bytesMatch(recording.mime_type, head))
      await refuse(new UnsupportedMediaTypeException(NOT_MEDIA));
    // trash: the row was read in use a moment ago, after assertRecordingAccess.
    const queued = await this.prisma.recording.update({
      where: { id },
      data: { status: 'queued', file_size: size },
      select: ROW,
    });
    this.live?.recording(queued.chat_id, id, 'added', userId, {
      title: queued.title,
      kind: queued.kind,
    });
    this.schedule(id);
    return this.view(queued);
  }

  /* ---------- Changing ---------- */

  async rename(userId: string, id: string, title: string) {
    const { row } = await assertRecordingAccess(
      this.prisma,
      userId,
      id,
      'write',
    );
    const clean = title.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE);
    if (!clean) throw new BadRequestException('Give the recording a title');
    // trash: after assertRecordingAccess, which refuses a recording in the trash.
    const renamed = await this.prisma.recording.update({
      where: { id },
      data: { title: clean },
      select: ROW,
    });
    this.live?.recording(row.chat_id, id, 'renamed', userId, { title: clean });
    return this.view(renamed);
  }

  /** Transcribes again from where it stopped: for a recording that failed. Anyone who may write in the chat may. */
  async retry(userId: string, id: string): Promise<RecordingView> {
    await assertRecordingAccess(this.prisma, userId, id, 'write');
    const claimed = await this.prisma.recording.updateMany({
      where: { id, ...LIVE_RECORDING, status: 'failed' },
      data: {
        status: 'queued',
        error: null,
        attempts: 0,
        claimed_at: null,
        claimed_by: null,
      },
    });
    if (claimed.count === 0)
      throw new ConflictException(
        'This recording is not waiting to be tried again',
      );
    await this.prisma.recordingPiece.updateMany({
      where: { recording_id: id, status: 'failed' },
      data: { status: 'pending', attempts: 0, error: null },
    });
    const row = await this.row(id);
    this.live?.recording(row.chat_id, id, 'progress', userId, {
      status: 'queued',
      pieces_done: row.pieces_done,
      pieces_total: row.pieces_total,
    });
    this.schedule(id);
    return this.view(row);
  }

  /** Stops an upload that has not finished: the recording never existed for anyone else, so it is removed rather than moved to the trash, and its count is given back. */
  async cancelUpload(userId: string, id: string): Promise<boolean> {
    const row = await this.prisma.recording.findFirst({
      where: { id, created_by: userId, status: 'uploading', ...LIVE_RECORDING },
      select: { id: true },
    });
    if (!row) return false;
    await this.discard(id);
    return true;
  }

  /* ---------- The plan's count ---------- */

  /** Gives back the count taken for a recording of which nothing was transcribed; once only, whoever asks (a conditional update decides). */
  async giveBack(id: string): Promise<boolean> {
    // trash: a recording moved to the trash before any of it was transcribed gives its count back, so this reads it there too.
    const row = await this.prisma.recording.findUnique({
      where: { id },
      select: {
        created_by: true,
        usage_measure: true,
        usage_period: true,
        usage_amount: true,
      },
    });
    if (!row?.usage_measure || !row.usage_period || row.usage_amount <= 0)
      return false;
    // trash: as above; the condition on the amount makes the give-back happen once.
    const taken = await this.prisma.recording.updateMany({
      where: { id, usage_amount: row.usage_amount },
      data: { usage_amount: 0 },
    });
    if (taken.count === 0) return false;
    await this.plans.give({
      userId: row.created_by,
      measure: row.usage_measure as MonthlyMeasure,
      period: row.usage_period,
      amount: row.usage_amount,
    });
    return true;
  }

  /** Removes a recording that never became one (its upload failed a check, was stopped, or never arrived): the row, the object, and the count. */
  async discard(id: string): Promise<void> {
    // trash: removes a recording that never became one, whatever its state.
    const row = await this.prisma.recording.findUnique({
      where: { id },
      select: { s3_key: true },
    });
    if (!row) return;
    await this.giveBack(id).catch(() => undefined);
    // trash: as above.
    await this.prisma.recording.deleteMany({ where: { id } });
    await this.cleanup?.remove([row.s3_key], 'recording');
  }

  /** Removes the recordings whose file never arrived. Run by the worker's sweep. */
  async discardStaleUploads(now = new Date()): Promise<number> {
    // trash: an upload that never finished was never shown to anyone, so it cannot be in the trash.
    const stale = await this.prisma.recording.findMany({
      where: {
        status: 'uploading',
        created_at: { lt: new Date(now.getTime() - UPLOAD_GRACE_MS) },
      },
      select: { id: true },
      take: 50,
    });
    for (const { id } of stale)
      await this.discard(id).catch((error: unknown) =>
        this.logger.warn(
          `A recording whose file never arrived was not removed: ${(error as Error)?.name ?? 'error'}`,
        ),
      );
    return stale.length;
  }
}

/** The plan refusal's status, for a caller that turns it into a sentence on the recording. */
export const isPlanRefusal = (error: unknown): error is HttpException =>
  error instanceof HttpException &&
  error.getStatus() === (HttpStatus.PAYMENT_REQUIRED as number);
