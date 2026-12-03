/**
 * The one place the backend asks the AI service about a recording: what the file is (its length, whether it has a picture, where the pauses are), the words of one piece of it, and the stills of one piece of a video. Each request is signed with the internal signature and carries a one-hour address the service reads the file from, never the file itself. Neither the address, the words, nor anything of the file is logged: only statuses and timings.
 *
 * Outside production, with no AI service to ask (no PYTHON_SERVER_URL or INTERNAL_API_SECRET set, the service not running, or the service without a speech provider), a piece's words come from the test transcriber and the answer says so (`transcriber: "test"`); the file never leaves a development machine unless PYTHON_SERVER_URL points somewhere. In production the test transcriber is never reached: a service that cannot answer fails the piece, which is retried and then reported.
 */
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { signedJson } from '../../common/internal-hmac';
import { siteUrls } from '../../common/site';
import { segmentsOf, type SpokenSegment } from './transcript';
import { TEST_TRANSCRIBER, testTranscript } from './test-transcriber';

export const PROBE_PATH = '/api/v1/media/probe';
export const TRANSCRIBE_PATH = '/api/v1/media/transcribe';
export const STILLS_PATH = '/api/v1/media/stills';
export const SEEKABLE_PATH = '/api/v1/media/seekable';

/** Why a request to the AI service did not give an answer. `unavailable`: it is not running or not set up for this (no provider, no media tools); `unreadable`: it could not read the file; `busy`: it or its provider is over a rate limit; `failed`: anything else. */
export type MediaFailure = 'unavailable' | 'unreadable' | 'busy' | 'failed';

export class MediaError extends Error {
  constructor(
    readonly failure: MediaFailure,
    /** The service's own code when it sent one (`media_tools_missing`, `speech_unconfigured`). */
    readonly code: string | null = null,
  ) {
    super(failure);
    this.name = 'MediaError';
  }
}

export interface MediaProbe {
  durationMs: number;
  hasAudio: boolean;
  hasVideo: boolean;
  width: number | null;
  height: number | null;
  /** Pauses in the speech, in milliseconds, where a piece may end. */
  cuts: number[];
}

export interface PieceTranscript {
  segments: SpokenSegment[];
  language: string | null;
  /** Whether the service gave each stretch its own times; false when its words were spread over the piece. */
  timed: boolean;
  transcriber: 'speech' | typeof TEST_TRANSCRIBER;
}

export interface Still {
  atMs: number;
  width: number;
  height: number;
  jpeg: Buffer;
}

@Injectable()
export class MediaClient {
  private readonly logger = new Logger(MediaClient.name);
  /** How long the test transcriber takes for a piece, so the page's progress can be seen; nothing in a test run. */
  testDelayMs = process.env.NODE_ENV === 'test' ? 0 : 1_500;

  constructor(private readonly config: ConfigService) {}

  get production(): boolean {
    return this.config.get<string>('NODE_ENV') === 'production';
  }

  /** Whether there is an AI service to ask. A development machine reaches one only when it is told where one is, so a file is never sent to the production service from there. */
  get reachable(): boolean {
    return (
      Boolean(this.config.get<string>('INTERNAL_API_SECRET')) &&
      (this.production || Boolean(this.config.get('PYTHON_SERVER_URL')))
    );
  }

  private async ask<T>(
    path: string,
    body: Record<string, unknown>,
    timeout: number,
  ): Promise<T> {
    const secret = this.config.get<string>('INTERNAL_API_SECRET') || '';
    if (!this.reachable) throw new MediaError('unavailable');
    const started = Date.now();
    try {
      // The body is signed with the request (common/internal-hmac.ts), so it is sent as the exact string signed.
      const signed = signedJson(secret, path, body);
      const response = await axios.post<T>(`${siteUrls().ai}${path}`, signed.data, {
        headers: signed.headers,
        timeout,
        maxContentLength: 64 * 1024 * 1024,
      });
      return response.data;
    } catch (error) {
      const status = axios.isAxiosError(error)
        ? error.response?.status
        : undefined;
      const data = axios.isAxiosError(error)
        ? (error.response?.data as { code?: unknown } | undefined)
        : undefined;
      const code = typeof data?.code === 'string' ? data.code : null;
      // The status and the socket code only: an error's message can carry the address the file is read from.
      this.logger.warn(
        `The AI service did not answer ${path} (status ${status ?? 'none'}, ${(axios.isAxiosError(error) ? error.code : null) ?? 'no code'}, ${Date.now() - started} ms)`,
      );
      if (status === 503 || status === undefined)
        throw new MediaError('unavailable', code);
      if (status === 400 || status === 413 || status === 415)
        throw new MediaError('unreadable', code);
      if (status === 429) throw new MediaError('busy', code);
      throw new MediaError('failed', code);
    }
  }

  /** What the file is. Throws MediaError; `unavailable` means the caller goes on with what the browser said. */
  async probe(url: string): Promise<MediaProbe> {
    const data = await this.ask<Record<string, unknown>>(
      PROBE_PATH,
      { url },
      10 * 60_000,
    );
    const seconds = typeof data.duration === 'number' ? data.duration : 0;
    const whole = (value: unknown) =>
      typeof value === 'number' && Number.isFinite(value) && value > 0
        ? Math.round(value)
        : null;
    return {
      durationMs: Math.max(0, Math.round(seconds * 1000)),
      hasAudio: data.has_audio !== false,
      hasVideo: data.has_video === true,
      width: whole(data.width),
      height: whole(data.height),
      cuts: Array.isArray(data.cuts)
        ? data.cuts
            .filter((c): c is number => typeof c === 'number' && c > 0)
            .map((c) => Math.round(c * 1000))
        : [],
    };
  }

  /** The words of one piece. Outside production, a service that is not there or has no speech provider hands over to the test transcriber; in production that is a failure of the piece. */
  async transcribe(
    url: () => Promise<string>,
    startMs: number,
    endMs: number,
    whole: boolean,
  ): Promise<PieceTranscript> {
    if (this.reachable) {
      try {
        const data = await this.ask<Record<string, unknown>>(
          TRANSCRIBE_PATH,
          { url: await url(), start: startMs / 1000, end: endMs / 1000, whole },
          5 * 60_000,
        );
        const { segments, timed } = segmentsOf(data, startMs, endMs);
        return {
          segments,
          timed,
          language:
            typeof data.language === 'string' && data.language
              ? data.language.slice(0, 16)
              : null,
          transcriber: 'speech',
        };
      } catch (error) {
        const unavailable =
          error instanceof MediaError && error.failure === 'unavailable';
        if (!unavailable || this.production) throw error;
      }
    }
    if (this.production) throw new MediaError('unavailable');
    if (this.testDelayMs > 0)
      await new Promise((resolve) => setTimeout(resolve, this.testDelayMs));
    const scripted = testTranscript(startMs, endMs, this.production);
    return { ...scripted, timed: true, transcriber: TEST_TRANSCRIBER };
  }

  /** Has a browser's recording written again with a seek index (and its length), without encoding anything, and put back at `putUrl`, a signed address for the same stored file. Answers the new file's size and length. Throws MediaError; `unavailable` with `media_tools_missing`, or `unreadable`, means the recording is kept as it is. */
  async seekable(
    url: string,
    putUrl: string,
    contentType: string,
  ): Promise<{ bytes: number; durationMs: number }> {
    const data = await this.ask<Record<string, unknown>>(
      SEEKABLE_PATH,
      { url, put_url: putUrl, content_type: contentType },
      20 * 60_000,
    );
    const whole = (value: unknown) =>
      typeof value === 'number' && Number.isFinite(value) && value > 0
        ? value
        : 0;
    return {
      bytes: Math.round(whole(data.bytes)),
      durationMs: Math.round(whole(data.duration) * 1000),
    };
  }

  /** The stills of one piece of a video, where the picture changed. Throws MediaError; `unavailable` (no service, or one without the tools to read frames) means the video is kept without stills. */
  async stills(url: string, startMs: number, endMs: number): Promise<Still[]> {
    const data = await this.ask<{ stills?: unknown }>(
      STILLS_PATH,
      { url, start: startMs / 1000, end: endMs / 1000 },
      10 * 60_000,
    );
    const out: Still[] = [];
    for (const entry of Array.isArray(data.stills) ? data.stills : []) {
      if (!entry || typeof entry !== 'object') continue;
      const s = entry as Record<string, unknown>;
      if (typeof s.at !== 'number' || typeof s.jpeg_base64 !== 'string')
        continue;
      const jpeg = Buffer.from(s.jpeg_base64, 'base64');
      // A JPEG starts with FF D8; anything else is not kept.
      if (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) continue;
      out.push({
        atMs: Math.min(endMs, Math.max(startMs, Math.round(s.at * 1000))),
        width: typeof s.width === 'number' ? Math.round(s.width) : 0,
        height: typeof s.height === 'number' ? Math.round(s.height) : 0,
        jpeg,
      });
    }
    return out;
  }
}
