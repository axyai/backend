/**
 * Dictation: one clip of speech in, its words out. The clip is checked (a kind of audio a browser records, not empty, not over the limits), then sent to the AI service with the internal signature, and the words come straight back. The audio lives in memory for the length of the request and is never written anywhere; neither the audio nor the words are logged, only sizes and timings.
 *
 * Outside production, with no speech service to ask (no PYTHON_SERVER_URL or INTERNAL_API_SECRET set, the service not running, or the service without a provider key), the test transcriber answers from a script and the answer says so (`transcriber: "test"`); audio never leaves a development machine unless PYTHON_SERVER_URL points somewhere. In production the test transcriber is never reached: a service that cannot answer is a 503 with one plain sentence.
 */
import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  PayloadTooLargeException,
  ServiceUnavailableException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import FormData from 'form-data';
import { signInternalRequest } from '../common/internal-hmac';
import { siteUrls } from '../common/site';
import {
  DICTATION_SLACK_MS,
  MAX_DICTATION_BYTES,
  MAX_DICTATION_MS,
  MIN_DICTATION_BYTES,
  MIN_DICTATION_MS,
  audioKind,
} from './speech.limits';
import {
  TEST_TRANSCRIBER,
  durationFromBytes,
  testTranscript,
} from './test-transcriber';

/** The AI service's route, which is also what gets signed. */
export const SPEECH_PATH = '/api/v1/speech/transcribe';

/** The one sentence a page shows when nothing can transcribe. */
export const SPEECH_UNAVAILABLE = 'Dictation is unavailable right now';

export interface Clip {
  buffer: Buffer;
  mimetype?: string;
  size: number;
}

export interface Transcript {
  text: string;
  /** The language the service heard, as it names it; null when it did not say. */
  language: string | null;
  duration_ms: number | null;
  /** `speech` for the real service; `test` for the scripted transcript, which exists only outside production. */
  transcriber: 'speech' | typeof TEST_TRANSCRIBER;
}

const unavailable = () =>
  new ServiceUnavailableException({
    message: SPEECH_UNAVAILABLE,
    code: 'speech_unavailable',
  });

@Injectable()
export class SpeechService {
  private readonly logger = new Logger(SpeechService.name);
  /** How long the test transcriber takes, so the page's transcribing state can be seen; nothing in a test run. */
  testDelayMs = process.env.NODE_ENV === 'test' ? 0 : 700;

  constructor(private readonly config: ConfigService) {}

  private get production(): boolean {
    return this.config.get<string>('NODE_ENV') === 'production';
  }

  /** Refuses a clip that is missing, empty, too short, too long, too large, or not audio, each with a sentence for the person; returns its kind and its declared length. */
  check(clip: Clip | undefined, declaredMs: unknown) {
    if (!clip?.buffer?.length)
      throw new BadRequestException('No audio was sent');
    if (clip.size > MAX_DICTATION_BYTES)
      throw new PayloadTooLargeException(
        'That recording is too large to transcribe',
      );
    let durationMs: number | null = null;
    if (declaredMs !== undefined && declaredMs !== null && declaredMs !== '') {
      durationMs = Number(declaredMs);
      if (!Number.isInteger(durationMs) || durationMs < 0)
        throw new BadRequestException('duration_ms must be a whole number');
      if (durationMs > MAX_DICTATION_MS + DICTATION_SLACK_MS)
        throw new PayloadTooLargeException(
          `Dictation stops at ${MAX_DICTATION_MS / 60_000} minutes`,
        );
    }
    if (
      clip.size < MIN_DICTATION_BYTES ||
      (durationMs !== null && durationMs < MIN_DICTATION_MS)
    )
      throw new BadRequestException('That was too short to transcribe');
    const kind = audioKind(clip.mimetype, clip.buffer);
    if (!kind)
      throw new UnsupportedMediaTypeException(
        'That is not audio Axya can transcribe',
      );
    return { kind, durationMs };
  }

  async transcribe(
    clip: Clip | undefined,
    declaredMs: unknown,
  ): Promise<Transcript> {
    const { kind, durationMs } = this.check(clip, declaredMs);
    const audio = clip as Clip;
    const started = Date.now();
    const secret = this.config.get<string>('INTERNAL_API_SECRET') || '';
    // A development machine reaches a speech service only when it is told where one is, so a clip is never sent to the production service from there.
    const reachable =
      Boolean(secret) &&
      (this.production || Boolean(this.config.get('PYTHON_SERVER_URL')));

    if (reachable) {
      const answer = await this.ask(audio, kind, secret);
      if (answer !== 'unconfigured') {
        this.logger.log(
          `Dictation: ${audio.size} bytes in ${Date.now() - started} ms`,
        );
        return { ...answer, duration_ms: answer.duration_ms ?? durationMs };
      }
    }
    if (this.production) throw unavailable();

    if (this.testDelayMs > 0)
      await new Promise((resolve) => setTimeout(resolve, this.testDelayMs));
    const length = durationMs ?? durationFromBytes(audio.size);
    return {
      ...testTranscript(length, this.production),
      duration_ms: length,
      transcriber: TEST_TRANSCRIBER,
    };
  }

  /** One signed request to the AI service. `unconfigured` means it has no speech provider or is not running, which outside production hands over to the test transcriber; any other failure is a refusal here. */
  private async ask(
    clip: Clip,
    kind: { type: string; extension: string },
    secret: string,
  ): Promise<Transcript | 'unconfigured'> {
    const form = new FormData();
    form.append('audio', clip.buffer, {
      filename: `dictation.${kind.extension}`,
      contentType: kind.type,
    });
    // The body is signed with the request (common/internal-hmac.ts), so the form is sent as the exact bytes signed.
    const body = form.getBuffer();
    try {
      const response = await axios.post(
        `${siteUrls().ai}${SPEECH_PATH}`,
        body,
        {
          headers: {
            ...form.getHeaders(),
            ...signInternalRequest(secret, 'POST', SPEECH_PATH, body),
          },
          timeout: 90_000,
          maxBodyLength: MAX_DICTATION_BYTES + 64 * 1024,
          maxContentLength: 2 * 1024 * 1024,
        },
      );
      const data = (response.data ?? {}) as {
        text?: unknown;
        language?: unknown;
        duration?: unknown;
      };
      return {
        text: typeof data.text === 'string' ? data.text.trim() : '',
        language:
          typeof data.language === 'string' && data.language
            ? data.language
            : null,
        duration_ms:
          typeof data.duration === 'number' && data.duration > 0
            ? Math.round(data.duration * 1000)
            : null,
        transcriber: 'speech',
      };
    } catch (error) {
      const status = axios.isAxiosError(error)
        ? error.response?.status
        : undefined;
      const code = axios.isAxiosError(error) ? error.code : undefined;
      // The status and the socket code only: an error's message can carry the request, and nothing of the clip belongs in a log.
      this.logger.warn(
        `The speech service did not transcribe (status ${status ?? 'none'}, ${code ?? 'no code'})`,
      );
      if (status === 503 || status === undefined) return 'unconfigured';
      if (status === 413)
        throw new PayloadTooLargeException(
          'That recording is too large to transcribe',
        );
      if (status === 400)
        throw new BadRequestException('That recording could not be read');
      if (status === 429)
        throw new HttpException(
          {
            message: 'Dictation is busy, try again in a minute',
            code: 'rate_limited',
            retry_after: 60,
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      throw unavailable();
    }
  }
}
