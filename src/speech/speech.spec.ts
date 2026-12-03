import { ExecutionContext, HttpException, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { createHash, createHmac } from 'crypto';
import { UserRateLimit } from '../ai/ai-limits';
import { DictationRateGuard } from './dictation-rate.guard';
import {
  DICTATION_PER_HOUR,
  DICTATION_PER_MINUTE,
  MAX_DICTATION_BYTES,
  MAX_DICTATION_MS,
  audioKind,
} from './speech.limits';
import {
  SPEECH_PATH,
  SPEECH_UNAVAILABLE,
  SpeechService,
  type Clip,
} from './speech.service';
import { TEST_TRANSCRIBER, testTranscript } from './test-transcriber';

jest.mock('axios', () => {
  const actual = jest.requireActual<{ isAxiosError: unknown }>('axios');
  return {
    __esModule: true,
    default: { post: jest.fn(), isAxiosError: actual.isAxiosError },
  };
});
const post = (axios as unknown as { post: jest.Mock }).post;

const SECRET = 'throwaway-test-secret';
const WORDS = 'every bounded monotone sequence converges';

/** A clip that starts as a real file of its kind does, padded to `size` bytes. */
function clip(type = 'audio/webm;codecs=opus', size = 4096): Clip {
  const heads: Record<string, Buffer> = {
    'audio/webm': Buffer.from([0x1a, 0x45, 0xdf, 0xa3]),
    'audio/ogg': Buffer.from('OggS'),
    'audio/mp4': Buffer.concat([Buffer.alloc(4), Buffer.from('ftyp')]),
    'audio/wav': Buffer.concat([
      Buffer.from('RIFF'),
      Buffer.alloc(4),
      Buffer.from('WAVE'),
    ]),
  };
  const head = heads[type.split(';')[0]] ?? Buffer.from('not audio at all');
  const buffer = Buffer.concat([
    head,
    Buffer.alloc(Math.max(0, size - head.length), 7),
  ]);
  return { buffer, mimetype: type, size: buffer.length };
}

function service(env: Record<string, string | undefined>) {
  const made = new SpeechService(
    new ConfigService({ INTERNAL_API_SECRET: SECRET, ...env }),
  );
  made.testDelayMs = 0;
  return made;
}

const refusal = async (work: Promise<unknown>) => {
  const error = await work.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(HttpException);
  const http = error as HttpException;
  const body = http.getResponse();
  return {
    status: http.getStatus(),
    message:
      typeof body === 'string' ? body : (body as { message: string }).message,
    body,
  };
};

const upstream = (status: number | undefined, code?: string) =>
  Object.assign(new Error(`Request failed: ${WORDS}`), {
    isAxiosError: true,
    code,
    response:
      status === undefined ? undefined : { status, data: { detail: WORDS } },
  });

describe('Dictation', () => {
  const savedEnv = { ...process.env };
  let logged: string[];

  beforeEach(() => {
    post.mockReset();
    logged = [];
    for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const)
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation((...args: unknown[]) => {
          logged.push(
            args
              .map((a) => (typeof a === 'string' ? a : JSON.stringify(a)))
              .join(' '),
          );
        });
    process.env.PYTHON_SERVER_URL = 'http://speech.test:8000';
  });
  afterEach(() => {
    jest.restoreAllMocks();
    process.env = { ...savedEnv };
  });

  describe('what a clip may be', () => {
    const speech = service({ NODE_ENV: 'development' });

    it('takes the containers a browser records, by their first bytes', () => {
      expect(audioKind('audio/webm;codecs=opus', clip().buffer)).toEqual({
        type: 'audio/webm',
        extension: 'webm',
      });
      expect(
        audioKind('audio/ogg; codecs=opus', clip('audio/ogg').buffer)
          ?.extension,
      ).toBe('ogg');
      expect(audioKind('audio/mp4', clip('audio/mp4').buffer)?.extension).toBe(
        'm4a',
      );
      expect(
        audioKind('audio/x-wav', clip('audio/wav').buffer)?.extension,
      ).toBe('wav');
    });

    it('refuses a type that is not audio, and audio whose bytes are something else', async () => {
      expect(
        (await refusal(speech.transcribe(clip('application/pdf'), 2000)))
          .status,
      ).toBe(415);
      expect(
        (await refusal(speech.transcribe(clip('text/html'), 2000))).status,
      ).toBe(415);
      const disguised = { ...clip('application/pdf'), mimetype: 'audio/webm' };
      const answer = await refusal(speech.transcribe(disguised, 2000));
      expect(answer.status).toBe(415);
      expect(answer.message).toBe('That is not audio Axya can transcribe');
    });

    it('refuses nothing, an empty clip, and a clip too short to hold a word', async () => {
      expect((await refusal(speech.transcribe(undefined, 2000))).status).toBe(
        400,
      );
      expect(
        (
          await refusal(
            speech.transcribe(
              { buffer: Buffer.alloc(0), mimetype: 'audio/webm', size: 0 },
              2000,
            ),
          )
        ).status,
      ).toBe(400);
      expect(
        (await refusal(speech.transcribe(clip('audio/webm', 100), 2000)))
          .message,
      ).toBe('That was too short to transcribe');
      expect((await refusal(speech.transcribe(clip(), 120))).message).toBe(
        'That was too short to transcribe',
      );
    });

    it('refuses a clip over the size limit or declared longer than the limit', async () => {
      const large = await refusal(
        speech.transcribe(clip('audio/webm', MAX_DICTATION_BYTES + 1), 2000),
      );
      expect(large.status).toBe(413);
      const long = await refusal(
        speech.transcribe(clip(), MAX_DICTATION_MS + 60_000),
      );
      expect(long.status).toBe(413);
      expect(long.message).toBe('Dictation stops at 5 minutes');
      expect((await refusal(speech.transcribe(clip(), 'soon'))).status).toBe(
        400,
      );
      expect(post).not.toHaveBeenCalled();
    });

    it('takes a clip at the limits', async () => {
      const answer = await speech.transcribe(
        clip('audio/webm', MAX_DICTATION_BYTES),
        MAX_DICTATION_MS,
      );
      expect(answer.transcriber).toBe(TEST_TRANSCRIBER);
    });
  });

  describe('the speech service', () => {
    it('is sent the clip with the internal signature, and its words come back', async () => {
      post.mockResolvedValue({
        data: {
          text: `  ${WORDS} `,
          language: 'en',
          duration: 3.2,
          segments: [{ text: WORDS }],
        },
      });
      const answer = await service({ NODE_ENV: 'production' }).transcribe(
        clip(),
        3000,
      );
      expect(answer).toEqual({
        text: WORDS,
        language: 'en',
        duration_ms: 3200,
        transcriber: 'speech',
      });

      const [url, body, options] = post.mock.calls[0] as [
        string,
        Buffer,
        { headers: Record<string, string> },
      ];
      expect(url).toBe(`http://speech.test:8000${SPEECH_PATH}`);
      const timestamp = options.headers['X-Internal-Timestamp'];
      expect(Math.abs(Number(timestamp) - Date.now() / 1000)).toBeLessThan(5);
      // The form is sent as the exact bytes signed, and their hash is in the signature.
      const bodySha256 = createHash('sha256').update(body).digest('hex');
      expect(options.headers['X-Internal-Body-SHA256']).toBe(bodySha256);
      expect(options.headers['X-Internal-Signature']).toBe(
        createHmac('sha256', SECRET)
          .update(`${timestamp}.POST.${SPEECH_PATH}.${bodySha256}`)
          .digest('hex'),
      );
      expect(options.headers['content-type']).toMatch(
        /^multipart\/form-data; boundary=/,
      );
    });

    it('never has the secret, the audio, or the words in a log, whether it works or not', async () => {
      const audio = clip();
      post.mockResolvedValueOnce({ data: { text: WORDS, language: 'en' } });
      await service({ NODE_ENV: 'production' }).transcribe(audio, 3000);
      post.mockRejectedValueOnce(upstream(500));
      await refusal(
        service({ NODE_ENV: 'production' }).transcribe(audio, 3000),
      );
      post.mockRejectedValueOnce(upstream(undefined, 'ECONNREFUSED'));
      await refusal(
        service({ NODE_ENV: 'production' }).transcribe(audio, 3000),
      );
      const all = logged.join('\n');
      expect(logged.length).toBeGreaterThan(0);
      expect(all).not.toContain(WORDS);
      expect(all).not.toContain('bounded');
      expect(all).not.toContain(SECRET);
      expect(all).not.toContain(audio.buffer.toString('base64').slice(0, 24));
      expect(all).not.toContain(audio.buffer.toString('latin1', 0, 24));
    });

    it('keeps nothing of the clip after the request', async () => {
      post.mockResolvedValue({ data: { text: WORDS } });
      const speech = service({ NODE_ENV: 'production' });
      await speech.transcribe(clip(), 3000);
      const kept = Object.values(
        speech as unknown as Record<string, unknown>,
      ).filter(
        (value) =>
          Buffer.isBuffer(value) ||
          (typeof value === 'string' && value.includes(WORDS)),
      );
      expect(kept).toEqual([]);
    });
  });

  describe('when nothing can transcribe, in production', () => {
    const cases: [string, () => void, Record<string, string | undefined>][] = [
      [
        'the service has no provider (503)',
        () => post.mockRejectedValue(upstream(503)),
        {},
      ],
      [
        'the service is not running',
        () => post.mockRejectedValue(upstream(undefined, 'ECONNREFUSED')),
        {},
      ],
      [
        'the service fails (500)',
        () => post.mockRejectedValue(upstream(500)),
        {},
      ],
      [
        'the service refuses the signature (401)',
        () => post.mockRejectedValue(upstream(401)),
        {},
      ],
      [
        'no internal secret is set',
        () => undefined,
        { INTERNAL_API_SECRET: '' },
      ],
    ];
    it.each(cases)(
      'answers one plain sentence when %s, and never the test transcriber',
      async (_name, arrange, env) => {
        arrange();
        const answer = await refusal(
          service({ NODE_ENV: 'production', ...env }).transcribe(clip(), 3000),
        );
        expect(answer.status).toBe(503);
        expect(answer.body).toEqual({
          message: SPEECH_UNAVAILABLE,
          code: 'speech_unavailable',
        });
        expect(JSON.stringify(answer.body)).not.toContain(WORDS);
      },
    );

    it('refuses to make a test transcript at all', () => {
      expect(() => testTranscript(4000, true)).toThrow();
    });
  });

  describe('the test transcriber, outside production', () => {
    it('answers from a script when no service address is set, and sends the clip nowhere', async () => {
      delete process.env.PYTHON_SERVER_URL;
      const answer = await service({ NODE_ENV: 'development' }).transcribe(
        clip(),
        9000,
      );
      expect(post).not.toHaveBeenCalled();
      expect(answer.transcriber).toBe('test');
      expect(answer.language).toBe('en');
      expect(answer.duration_ms).toBe(9000);
      expect(
        answer.text.startsWith('Test transcript of a 9 second recording.'),
      ).toBe(true);
    });

    it.each([
      ['has no provider (503)', upstream(503)],
      ['is not running', upstream(undefined, 'ECONNREFUSED')],
    ])('answers from a script when the service %s', async (_name, failure) => {
      post.mockRejectedValue(failure);
      const answer = await service({
        NODE_ENV: 'development',
        PYTHON_SERVER_URL: 'http://speech.test:8000',
      }).transcribe(clip(), 2000);
      expect(post).toHaveBeenCalledTimes(1);
      expect(answer.transcriber).toBe('test');
    });

    it('uses the real service when it answers, and reports its other failures instead of hiding them', async () => {
      post.mockResolvedValueOnce({ data: { text: WORDS, language: 'en' } });
      const dev = service({
        NODE_ENV: 'development',
        PYTHON_SERVER_URL: 'http://speech.test:8000',
      });
      expect((await dev.transcribe(clip(), 2000)).transcriber).toBe('speech');
      post.mockRejectedValueOnce(upstream(401));
      expect((await refusal(dev.transcribe(clip(), 2000))).status).toBe(503);
    });

    it('grows with the length of the clip and depends on nothing else', () => {
      const short = testTranscript(1200, false).text;
      const medium = testTranscript(9000, false).text;
      const long = testTranscript(60_000, false).text;
      expect(short).toBe('Test transcript of a 1 second recording.');
      expect(medium.split('. ').length).toBe(3);
      expect(long.length).toBeGreaterThan(medium.length);
      expect(testTranscript(9000, false).text).toBe(medium);
      expect(medium).toContain('these words are scripted');
    });

    it('falls back to the size of a clip that came without a length', async () => {
      delete process.env.PYTHON_SERVER_URL;
      const answer = await service({ NODE_ENV: 'development' }).transcribe(
        clip('audio/webm', 60_000),
        undefined,
      );
      expect(answer.duration_ms).toBe(10_000);
      expect(
        answer.text.startsWith('Test transcript of a 10 second recording.'),
      ).toBe(true);
    });
  });

  describe('the per-person limit', () => {
    const context = (id: string | undefined) =>
      ({
        switchToHttp: () => ({
          getRequest: () => ({ user: id ? { id } : undefined }),
        }),
      }) as unknown as ExecutionContext;

    it('lets 15 through in a minute and refuses the next with the wait', () => {
      const guard = new DictationRateGuard();
      for (let i = 0; i < DICTATION_PER_MINUTE.limit; i++)
        expect(guard.canActivate(context('noether'))).toBe(true);
      let refused: HttpException | null = null;
      try {
        guard.canActivate(context('noether'));
      } catch (error) {
        refused = error as HttpException;
      }
      expect(refused?.getStatus()).toBe(429);
      const body = refused?.getResponse() as {
        code: string;
        retry_after: number;
        message: string;
      };
      expect(body.code).toBe('rate_limited');
      expect(body.retry_after).toBeGreaterThan(0);
      expect(body.retry_after).toBeLessThanOrEqual(60);
      expect(body.message).toBe(
        `Dictation is paused for ${body.retry_after} seconds`,
      );
      // Someone else is not held back by it.
      expect(guard.canActivate(context('gauss'))).toBe(true);
    });

    it('is 15 a minute and 120 an hour', () => {
      expect([
        DICTATION_PER_MINUTE.limit,
        DICTATION_PER_MINUTE.windowMs,
      ]).toEqual([15, 60_000]);
      expect([DICTATION_PER_HOUR.limit, DICTATION_PER_HOUR.windowMs]).toEqual([
        120, 3_600_000,
      ]);
      expect(DICTATION_PER_HOUR).toBeInstanceOf(UserRateLimit);
    });
  });
});
