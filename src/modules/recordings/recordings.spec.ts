import { HttpException, Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { createHash } from 'crypto';
import { PlanLimitsService } from '../../common/plan-limits.service';
import type { StorageService } from '../storage/storage.service';
import type { StorageCleanupService } from '../../trash/storage-cleanup.service';
import { TrashService } from '../../trash/trash.service';
import { MediaClient, MediaError } from './media-client.service';
import {
  FAILURES,
  LEASE_MS,
  RecordingWorker,
} from './recording-worker.service';
import { RecordingsService } from './recordings.service';
import {
  NOT_MEDIA,
  bytesMatch,
  cleanPeaks,
  lengthInWords,
  mediaType,
  pieceMs,
  planPieces,
  titleFromFileName,
} from './recording-limits';
import {
  PASSAGE_MAX_WORDS,
  buildPassages,
  segmentsOf,
  speakerLabel,
  spreadText,
  tidySegments,
} from './transcript';
import { LECTURE, TEST_NOTICE, testTranscript } from './test-transcriber';
import {
  recordingStore,
  type RecordingStore,
} from './recordings-store.testing-spec';

const MIN = 60_000;
const ADDRESS_SECRET = 'X-Amz-Signature=secret-4be1';

const config = (env: Record<string, string | undefined>) =>
  ({ get: (name: string) => env[name] }) as unknown as ConfigService;

/** The first bytes of each container, padded. */
const head = {
  webm: Buffer.concat([
    Buffer.from([0x1a, 0x45, 0xdf, 0xa3]),
    Buffer.alloc(12),
  ]),
  ogg: Buffer.concat([Buffer.from('OggS'), Buffer.alloc(12)]),
  mp4: Buffer.concat([
    Buffer.alloc(4),
    Buffer.from('ftypisom'),
    Buffer.alloc(8),
  ]),
  wav: Buffer.concat([
    Buffer.from('RIFF'),
    Buffer.alloc(4),
    Buffer.from('WAVE'),
    Buffer.alloc(4),
  ]),
  mp3: Buffer.concat([Buffer.from('ID3'), Buffer.alloc(13)]),
  flac: Buffer.concat([Buffer.from('fLaC'), Buffer.alloc(12)]),
  pdf: Buffer.concat([Buffer.from('%PDF-1.7'), Buffer.alloc(8)]),
};

describe('what a recording may be', () => {
  it('takes the audio and video types a browser records and a person uploads, by their own names', () => {
    expect(mediaType('audio/webm;codecs=opus')).toEqual({
      type: 'audio/webm',
      kind: 'audio',
      extension: 'webm',
    });
    expect(mediaType('AUDIO/X-M4A')).toMatchObject({
      type: 'audio/mp4',
      kind: 'audio',
    });
    expect(mediaType('audio/mp3')).toMatchObject({ type: 'audio/mpeg' });
    expect(mediaType('video/quicktime')).toMatchObject({
      kind: 'video',
      extension: 'mov',
    });
    expect(mediaType('video/x-matroska')).toMatchObject({
      kind: 'video',
      extension: 'mkv',
    });
    for (const other of [
      'application/pdf',
      'image/png',
      'text/html',
      'video/x-flv',
      '',
      undefined,
    ])
      expect(mediaType(other)).toBeNull();
  });

  it('believes the first bytes, not the declared type', () => {
    expect(bytesMatch('audio/webm', head.webm)).toBe(true);
    expect(bytesMatch('video/x-matroska', head.webm)).toBe(true);
    expect(bytesMatch('audio/ogg', head.ogg)).toBe(true);
    expect(bytesMatch('video/mp4', head.mp4)).toBe(true);
    expect(bytesMatch('audio/mp4', head.mp4)).toBe(true);
    expect(bytesMatch('audio/wav', head.wav)).toBe(true);
    expect(bytesMatch('audio/mpeg', head.mp3)).toBe(true);
    expect(
      bytesMatch(
        'audio/mpeg',
        Buffer.concat([
          Buffer.from([0xff, 0xfb, 0x90, 0x00]),
          Buffer.alloc(12),
        ]),
      ),
    ).toBe(true);
    expect(bytesMatch('audio/flac', head.flac)).toBe(true);
    expect(bytesMatch('audio/webm', head.pdf)).toBe(false);
    expect(bytesMatch('video/mp4', head.webm)).toBe(false);
    expect(bytesMatch('audio/wav', head.mp3)).toBe(false);
    expect(bytesMatch('audio/webm', Buffer.from([0x1a, 0x45]))).toBe(false);
  });

  it('cuts a recording into five-minute pieces, the last one never a stub', () => {
    expect(planPieces(12 * MIN)).toEqual([
      { start_ms: 0, end_ms: 5 * MIN },
      { start_ms: 5 * MIN, end_ms: 10 * MIN },
      { start_ms: 10 * MIN, end_ms: 12 * MIN },
    ]);
    expect(planPieces(40_000)).toEqual([{ start_ms: 0, end_ms: 40_000 }]);
    // Ten seconds past a piece's end join it rather than make a piece of their own.
    expect(planPieces(5 * MIN + 10_000)).toEqual([
      { start_ms: 0, end_ms: 5 * MIN + 10_000 },
    ]);
    expect(planPieces(0)).toEqual([]);
    const pieces = planPieces(8 * 3_600_000);
    expect(pieces).toHaveLength(96);
    expect(
      pieces.every((p, i) => i === 0 || p.start_ms === pieces[i - 1].end_ms),
    ).toBe(true);
  });

  it('ends a piece at a pause when one is near, so no word is cut in two', () => {
    const pieces = planPieces(12 * MIN, 5 * MIN, [
      4 * MIN + 50_000,
      7 * MIN,
      9 * MIN + 55_000,
    ]);
    expect(pieces.map((p) => p.end_ms)).toEqual([
      4 * MIN + 50_000,
      9 * MIN + 55_000,
      12 * MIN,
    ]);
    // A pause too far from where the piece would end is not used.
    expect(
      planPieces(12 * MIN, 5 * MIN, [3 * MIN]).map((p) => p.end_ms),
    ).toEqual([5 * MIN, 10 * MIN, 12 * MIN]);
  });

  it('reads the piece length from the environment only when it is sane', () => {
    expect(pieceMs({})).toBe(300_000);
    expect(pieceMs({ RECORDING_PIECE_SECONDS: '60' })).toBe(60_000);
    expect(pieceMs({ RECORDING_PIECE_SECONDS: '5' })).toBe(300_000);
    expect(pieceMs({ RECORDING_PIECE_SECONDS: 'many' })).toBe(300_000);
  });

  it('keeps peaks between 0 and 1 and at most a thousand of them', () => {
    expect(cleanPeaks([0.2, 2, -1, Number.NaN, 'x'])).toEqual([
      0.2, 1, 0, 0, 0,
    ]);
    expect(cleanPeaks([])).toBeNull();
    expect(cleanPeaks('nope')).toBeNull();
    const many = cleanPeaks(
      Array.from({ length: 5_000 }, (_, i) => (i % 5 === 0 ? 0.9 : 0.1)),
    );
    expect(many).toHaveLength(1_000);
    expect(many?.every((n) => n === 0.9)).toBe(true);
  });

  it('names a recording after its file and says a length in words', () => {
    expect(titleFromFileName('Seminar_2026-11-12_boundary_terms.mp4')).toBe(
      'Seminar 2026-11-12 boundary terms',
    );
    expect(titleFromFileName('.webm')).toBe('Recording');
    expect(lengthInWords(40_000)).toBe('40 seconds');
    expect(lengthInWords(14 * MIN)).toBe('14 minutes');
    expect(lengthInWords(65 * MIN)).toBe('1 hour 5 minutes');
  });
});

describe('from segments to timed paragraphs', () => {
  const sentence = (startMs: number, words: number, speaker?: string) => ({
    startMs,
    endMs: startMs + words * 400,
    text: `${Array.from({ length: words - 1 }, () => 'word').join(' ')} end.`,
    speaker,
  });

  it('closes a passage at a sentence end once it has enough words, each with its sentences and their times', () => {
    const segments = Array.from({ length: 12 }, (_, i) =>
      sentence(i * 4_500, 10),
    );
    const passages = buildPassages(segments, 0, 60_000);
    expect(passages.map((p) => p.word_count)).toEqual([70, 50]);
    expect(passages[0]).toMatchObject({
      start_ms: 0,
      end_ms: 6 * 4_500 + 4_000,
      speaker: null,
    });
    expect(passages[0].sentences).toHaveLength(7);
    expect(passages[0].sentences[1]).toEqual({
      s: 4_500,
      e: 8_500,
      t: segments[1].text,
    });
    expect(passages[0].text.split(' ')).toHaveLength(70);
    expect(passages[1].start_ms).toBe(7 * 4_500);
  });

  it('starts a new passage at a long pause and when the speaker changes', () => {
    const paused = buildPassages(
      [sentence(0, 30), sentence(20_000, 30)],
      0,
      60_000,
    );
    expect(paused.map((p) => p.start_ms)).toEqual([0, 20_000]);
    const two = buildPassages(
      [
        sentence(0, 5, 'SPEAKER_00'),
        sentence(2_100, 5, 'SPEAKER_01'),
        sentence(4_200, 5, 'SPEAKER_01'),
      ],
      0,
      60_000,
    );
    expect(two.map((p) => [p.speaker, p.sentences.length])).toEqual([
      ['Speaker 1', 1],
      ['Speaker 2', 2],
    ]);
  });

  it('never lets a passage grow past the most it holds', () => {
    const run = Array.from({ length: 40 }, (_, i) => ({
      startMs: i * 1_000,
      endMs: i * 1_000 + 900,
      text: 'ten words with no full stop at all in them',
      speaker: null,
    }));
    for (const passage of buildPassages(run, 0, 60_000))
      expect(passage.word_count).toBeLessThanOrEqual(PASSAGE_MAX_WORDS);
  });

  it('keeps every segment inside its piece and in order, and drops empty ones', () => {
    const tidy = tidySegments(
      [
        { startMs: 9_000, endMs: 12_000, text: ' late ' },
        { startMs: -500, endMs: 700_000, text: 'early' },
        { startMs: 2_000, endMs: 3_000, text: '   ' },
      ],
      1_000,
      10_000,
    );
    expect(tidy).toEqual([
      { startMs: 1_000, endMs: 10_000, text: 'early', speaker: null },
      { startMs: 9_000, endMs: 10_000, text: 'late', speaker: null },
    ]);
  });

  it('spreads words that came without times over the piece by the length of each sentence', () => {
    const spread = spreadText(
      'Short one. A sentence that is three times as long as it.',
      10_000,
      50_000,
    );
    expect(spread.map((s) => s.text)).toEqual([
      'Short one.',
      'A sentence that is three times as long as it.',
    ]);
    expect(spread[0].startMs).toBe(10_000);
    expect(spread[1].endMs).toBe(50_000);
    expect(spread[0].endMs).toBe(spread[1].startMs);
    expect(spread[0].endMs - 10_000).toBeLessThan(50_000 - spread[1].startMs);
  });

  it('reads the service’s segments in seconds, and falls back to its words when it gave no times', () => {
    const timed = segmentsOf(
      {
        segments: [
          { start: 300.5, end: 303, text: 'Let M be compact.', speaker: 2 },
          { text: 'no times' },
          null,
        ],
        text: 'ignored',
      },
      300_000,
      600_000,
    );
    expect(timed).toEqual({
      timed: true,
      segments: [
        {
          startMs: 300_500,
          endMs: 303_000,
          text: 'Let M be compact.',
          speaker: '2',
        },
      ],
    });
    const untimed = segmentsOf({ text: 'One. Two.' }, 0, 10_000);
    expect(untimed.timed).toBe(false);
    expect(untimed.segments.map((s) => s.text)).toEqual(['One.', 'Two.']);
    expect(segmentsOf({}, 0, 10_000)).toEqual({ timed: false, segments: [] });
  });

  it('names a speaker only from what the service said', () => {
    expect(speakerLabel(null)).toBeNull();
    expect(speakerLabel(undefined)).toBeNull();
    expect(speakerLabel('')).toBeNull();
    expect(speakerLabel(0)).toBe('Speaker 1');
    expect(speakerLabel('SPEAKER_03')).toBe('Speaker 4');
    expect(speakerLabel('Emmy Noether')).toBe('Emmy Noether');
    expect(speakerLabel({ name: 'x' })).toBeNull();
  });
});

describe('the test transcriber', () => {
  it('says what it is in the first sentence of every recording, then gives the lecture', () => {
    const { segments, language } = testTranscript(0, 5 * MIN, false);
    expect(segments[0]).toMatchObject({ startMs: 0, text: TEST_NOTICE });
    expect(segments[1].text).toBe(LECTURE[0]);
    expect(language).toBe('en');
    expect(
      segments.every((s, i) => i === 0 || s.startMs > segments[i - 1].startMs),
    ).toBe(true);
    expect(testTranscript(0, 2_000, false).segments).toEqual([
      { startMs: 0, endMs: 2_000, text: TEST_NOTICE },
    ]);
  });

  it('gives each piece its own stretch of the script, with no sentence in two pieces', () => {
    const first = testTranscript(0, 5 * MIN, false).segments;
    const second = testTranscript(5 * MIN, 10 * MIN, false).segments;
    expect(second[0].startMs).toBeGreaterThanOrEqual(5 * MIN);
    expect(second[0].startMs).toBeGreaterThan(first[first.length - 1].startMs);
    expect(second.some((s) => s.text === TEST_NOTICE)).toBe(false);
    const whole = testTranscript(0, 10 * MIN, false).segments;
    expect([...first, ...second].map((s) => s.startMs)).toEqual(
      whole.map((s) => s.startMs),
    );
  });

  it('does not exist in production', () => {
    expect(() => testTranscript(0, 60_000, true)).toThrow(
      'The test transcriber does not exist in production.',
    );
    const saved = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      expect(() => testTranscript(0, 60_000)).toThrow();
    } finally {
      process.env.NODE_ENV = saved;
    }
  });
});

describe('asking the AI service', () => {
  const url = () =>
    Promise.resolve(
      `https://bucket.test/development/recordings/a.webm?${ADDRESS_SECRET}`,
    );
  let post: jest.SpyInstance;
  const logged: string[] = [];
  let spies: jest.SpyInstance[] = [];

  beforeEach(() => {
    logged.length = 0;
    post = jest.spyOn(axios, 'post');
    spies = (['log', 'warn', 'error', 'debug'] as const).map((level) =>
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation((...args: unknown[]) => {
          logged.push(args.map(String).join(' '));
        }),
    );
  });
  afterEach(() => {
    post.mockRestore();
    for (const spy of spies) spy.mockRestore();
  });

  const refused = (status?: number, code?: string) =>
    Object.assign(
      new Error(
        `Request failed for https://bucket.test/a.webm?${ADDRESS_SECRET}`,
      ),
      {
        isAxiosError: true,
        code: status ? 'ERR_BAD_RESPONSE' : 'ECONNREFUSED',
        response: status ? { status, data: code ? { code } : {} } : undefined,
      },
    );

  it('answers from the test transcriber on a development machine with no service to ask, and calls nothing', async () => {
    const client = new MediaClient(config({ NODE_ENV: 'development' }));
    const answer = await client.transcribe(url, 0, 60_000, true);
    expect(answer.transcriber).toBe('test');
    expect(answer.segments[0].text).toBe(TEST_NOTICE);
    expect(post).not.toHaveBeenCalled();
    await expect(
      client.probe('https://bucket.test/a.webm'),
    ).rejects.toMatchObject({ failure: 'unavailable' });
    expect(post).not.toHaveBeenCalled();
  });

  it('hands over to the test transcriber outside production when the service is not running or has no speech provider', async () => {
    const client = new MediaClient(
      config({
        NODE_ENV: 'development',
        INTERNAL_API_SECRET: 's',
        PYTHON_SERVER_URL: 'http://localhost:8000',
      }),
    );
    post.mockRejectedValueOnce(refused(503, 'speech_unconfigured'));
    expect((await client.transcribe(url, 0, 60_000, true)).transcriber).toBe(
      'test',
    );
    post.mockRejectedValueOnce(refused());
    expect((await client.transcribe(url, 0, 60_000, true)).transcriber).toBe(
      'test',
    );
    // A file the service could not read is not papered over with scripted words.
    post.mockRejectedValueOnce(refused(400));
    await expect(client.transcribe(url, 0, 60_000, true)).rejects.toMatchObject(
      { failure: 'unreadable' },
    );
  });

  it('never reaches the test transcriber in production, whatever the service answers', async () => {
    const down = new MediaClient(config({ NODE_ENV: 'production' }));
    await expect(down.transcribe(url, 0, 60_000, true)).rejects.toBeInstanceOf(
      MediaError,
    );
    const client = new MediaClient(
      config({ NODE_ENV: 'production', INTERNAL_API_SECRET: 's' }),
    );
    for (const failure of [
      refused(503, 'speech_unconfigured'),
      refused(),
      refused(500),
      refused(429),
    ]) {
      post.mockRejectedValueOnce(failure);
      await expect(
        client.transcribe(url, 0, 60_000, true),
      ).rejects.toBeInstanceOf(MediaError);
    }
    post.mockResolvedValueOnce({
      data: {
        segments: [{ start: 1, end: 2, text: 'The boundary term vanishes.' }],
        language: 'en',
      },
    });
    const answer = await client.transcribe(url, 0, 60_000, true);
    expect(answer).toMatchObject({
      transcriber: 'speech',
      timed: true,
      language: 'en',
    });
    expect(answer.segments).toEqual([
      {
        startMs: 1_000,
        endMs: 2_000,
        text: 'The boundary term vanishes.',
        speaker: null,
      },
    ]);
  });

  it('signs each request and sends the address, never the file', async () => {
    const client = new MediaClient(
      config({ NODE_ENV: 'production', INTERNAL_API_SECRET: 's' }),
    );
    post.mockResolvedValueOnce({
      data: {
        duration: 754.2,
        has_audio: true,
        has_video: true,
        width: 1280,
        height: 720,
        cuts: [301.5, 'x', -1],
      },
    });
    expect(await client.probe('https://bucket.test/a.mp4')).toEqual({
      durationMs: 754_200,
      hasAudio: true,
      hasVideo: true,
      width: 1280,
      height: 720,
      cuts: [301_500],
    });
    const [address, body, options] = post.mock.calls[0] as [
      string,
      string,
      { headers: Record<string, string> },
    ];
    expect(address).toMatch(/\/api\/v1\/media\/probe$/);
    // Sent as the exact string signed, with its hash in the signature.
    expect(JSON.parse(body)).toEqual({ url: 'https://bucket.test/a.mp4' });
    expect(options.headers['X-Internal-Body-SHA256']).toBe(
      createHash('sha256').update(body).digest('hex'),
    );
    expect(options.headers['X-Internal-Signature']).toMatch(/^[0-9a-f]{64}$/);
  });

  it('keeps only stills that are JPEGs, inside the piece', async () => {
    const client = new MediaClient(
      config({ NODE_ENV: 'production', INTERNAL_API_SECRET: 's' }),
    );
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);
    post.mockResolvedValueOnce({
      data: {
        stills: [
          {
            at: 8,
            width: 960,
            height: 540,
            jpeg_base64: jpeg.toString('base64'),
          },
          { at: 9, jpeg_base64: Buffer.from('<svg/>').toString('base64') },
          { at: 9_999, jpeg_base64: jpeg.toString('base64') },
          'x',
        ],
      },
    });
    const stills = await client.stills('https://bucket.test/a.mp4', 0, 300_000);
    expect(stills.map((s) => s.atMs)).toEqual([8_000, 300_000]);
    expect(stills[0]).toMatchObject({ width: 960, height: 540 });
  });

  it('logs statuses and timings only: never the address, the words, or the error’s own text', async () => {
    const client = new MediaClient(
      config({ NODE_ENV: 'production', INTERNAL_API_SECRET: 's' }),
    );
    post.mockRejectedValueOnce(refused(500));
    await expect(
      client.transcribe(url, 0, 60_000, true),
    ).rejects.toBeInstanceOf(MediaError);
    post.mockResolvedValueOnce({
      data: {
        segments: [{ start: 1, end: 2, text: 'The boundary term vanishes.' }],
      },
    });
    await client.transcribe(url, 0, 60_000, true);
    expect(logged.length).toBeGreaterThan(0);
    for (const line of logged) {
      expect(line).not.toContain('secret-4be1');
      expect(line).not.toContain('bucket.test');
      expect(line).not.toContain('boundary term');
    }
  });
});

/* ---------- The service and the worker, over an in-memory table ---------- */

function fakeStorage(overrides: Partial<Record<string, unknown>> = {}): {
  storage: StorageService;
  mocks: FakeStorage;
} {
  const made = {
    configured: true,
    generatePresignedViewUrl: jest.fn((key: string) =>
      Promise.resolve(`https://bucket.test/${key}?${ADDRESS_SECRET}`),
    ),
    presignPut: jest.fn((key: string) =>
      Promise.resolve(`https://bucket.test/${key}?put`),
    ),
    recordingKey: (userId: string, chatId: string, name: string) =>
      `test/recordings/usr_${userId}/chat_${chatId}/1_${name}`,
    objectSize: jest.fn().mockResolvedValue(1_000_000),
    headBytes: jest.fn().mockResolvedValue(head.webm),
    ensureRoom: jest.fn().mockResolvedValue([]),
    uploadFile: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  };
  return {
    storage: made as unknown as StorageService,
    mocks: made,
  };
}

/** The storage calls a test changes the answers of. */
type FakeStorage = Record<
  'objectSize' | 'headBytes' | 'uploadFile' | 'presignPut' | 'ensureRoom',
  jest.Mock
>;

interface Bench {
  store: RecordingStore;
  storage: FakeStorage;
  plans: PlanLimitsService;
  service: RecordingsService;
  worker: RecordingWorker;
  media: MediaClient;
  live: { recording: jest.Mock };
  notify: { recordingRead: jest.Mock };
  cleanup: { remove: jest.Mock };
  /** What the chat was told about recordings, as [change, extra]. */
  told: () => [string, Record<string, unknown>][];
}

function bench(
  options: { store?: RecordingStore; media?: MediaClient } = {},
): Bench {
  const store = options.store ?? recordingStore();
  const { storage, mocks: storageMocks } = fakeStorage();
  const plans = new PlanLimitsService(store.prisma);
  plans.now = () => new Date(Date.UTC(2026, 10, 12));
  const live = { recording: jest.fn() };
  const notify = { recordingRead: jest.fn().mockResolvedValue(undefined) };
  const cleanup = {
    remove: jest.fn().mockResolvedValue({ removed: 1, kept: 0, queued: 0 }),
  };
  const service = new RecordingsService(
    store.prisma,
    storage,
    plans,
    live as never,
    cleanup as unknown as StorageCleanupService,
  );
  const media =
    options.media ?? new MediaClient(config({ NODE_ENV: 'development' }));
  media.testDelayMs = 0;
  const worker = new RecordingWorker(
    store.prisma,
    storage,
    media,
    service,
    plans,
    live as never,
    notify as never,
  );
  worker.retryWaits = [0, 0];
  return {
    store,
    storage: storageMocks,
    plans,
    service,
    worker,
    media,
    live,
    notify,
    cleanup,
    told: () =>
      live.recording.mock.calls.map((call: unknown[]) => [
        call[2] as string,
        call[4] as Record<string, unknown>,
      ]),
  };
}

/** A media client that is scripted piece by piece. */
function scriptedMedia(script: {
  probe?: () => Promise<unknown>;
  transcribe?: jest.Mock;
  stills?: jest.Mock;
  production?: boolean;
  reachable?: boolean;
}) {
  return {
    production: script.production ?? false,
    reachable: script.reachable ?? true,
    testDelayMs: 0,
    probe: jest.fn(
      script.probe ?? (() => Promise.reject(new MediaError('unavailable'))),
    ),
    transcribe:
      script.transcribe ??
      jest.fn((_url: unknown, startMs: number, endMs: number) =>
        Promise.resolve({
          ...testTranscript(startMs, endMs, false),
          timed: true,
          transcriber: 'speech',
        }),
      ),
    stills: script.stills ?? jest.fn().mockResolvedValue([]),
  } as unknown as MediaClient & {
    probe: jest.Mock;
    transcribe: jest.Mock;
    stills: jest.Mock;
  };
}

const run = async (b: Bench, id: unknown) => {
  b.worker.schedule(id as string);
  await b.worker.settled(id as string);
};

describe('bringing a recording in', () => {
  const chatAccess = (b: Bench, can: 'write' | 'read' | 'none' = 'write') => {
    const prisma = b.store.prisma as unknown as {
      chat: { findUnique: jest.Mock };
    };
    prisma.chat = {
      findUnique: jest.fn().mockResolvedValue(
        can === 'none'
          ? null
          : {
              id: 'chat-1',
              created_by: can === 'write' ? 'noether' : 'gauss',
              project_id: can === 'read' ? 'p' : null,
              deleted_at: null,
              participants: [],
              project:
                can === 'read'
                  ? {
                      created_by: 'gauss',
                      deleted_at: null,
                      members: [{ role: 'viewer' }],
                    }
                  : null,
            },
      ),
    };
  };
  const input = {
    chat_id: 'chat-1',
    file_name: 'Seminar on boundary terms.webm',
    mime_type: 'audio/webm;codecs=opus',
    file_size: 2_000_000,
    duration_ms: 20 * MIN,
    source: 'recorded' as const,
  };
  const status = (error: unknown) => (error as HttpException).getStatus();

  it('takes one audio recording from the month, keeps the recording as uploading, and answers with where to put the file', async () => {
    const b = bench();
    chatAccess(b);
    const started = await b.service.start('noether', {
      ...input,
      peaks: [0.1, 0.5],
    });
    expect(started.upload_url).toContain('usr_noether/chat_chat-1/');
    expect(started.upload_type).toBe('audio/webm');
    // The address is signed for the size declared, for a quarter of an hour, and only once the account has room for it.
    expect(b.storage.presignPut).toHaveBeenCalledWith(
      expect.stringContaining('usr_noether/chat_chat-1/'),
      'audio/webm',
      { bytes: 2_000_000, seconds: 15 * 60 },
    );
    expect(b.storage.ensureRoom).toHaveBeenCalledWith('noether', {}, 2_000_000);
    expect(started.recording).toMatchObject({
      title: 'Seminar on boundary terms',
      kind: 'audio',
      source: 'recorded',
      status: 'uploading',
      media_url: null,
      peaks: [0.1, 0.5],
    });
    expect(started.recording).not.toHaveProperty('s3_key');
    expect(b.store.usage).toEqual([
      expect.objectContaining({
        user_id: 'noether',
        measure: 'audio_recordings',
        used: 1,
      }),
    ]);
    expect(b.store.recordings[0]).toMatchObject({
      usage_measure: 'audio_recordings',
      usage_amount: 1,
      stills_status: 'none',
    });
  });

  it('counts a video by its length in seconds', async () => {
    const b = bench();
    chatAccess(b);
    await b.service.start('noether', {
      ...input,
      file_name: 'talk.mp4',
      mime_type: 'video/mp4',
      duration_ms: 90_500,
      source: 'upload',
    });
    expect(b.store.usage[0]).toMatchObject({
      measure: 'video_seconds',
      used: 91,
    });
    expect(b.store.recordings[0]).toMatchObject({
      kind: 'video',
      stills_status: 'pending',
      usage_amount: 91,
    });
  });

  it('refuses before anything is counted: a file that is not media, too short, too long, or larger than the plan uploads', async () => {
    const b = bench();
    chatAccess(b);
    await expect(
      b.service.start('noether', { ...input, mime_type: 'application/pdf' }),
    ).rejects.toMatchObject({ message: NOT_MEDIA });
    await expect(
      b.service.start('noether', { ...input, duration_ms: 400 }),
    ).rejects.toMatchObject({ message: 'That is too short to transcribe' });
    await expect(
      b.service.start('noether', { ...input, duration_ms: 9 * 3_600_000 }),
    ).rejects.toMatchObject({
      message: 'A recording can be up to 8 hours long',
    });
    const tooLarge = await b.service
      .start('noether', { ...input, file_size: 60 * 1024 * 1024 })
      .catch((e: unknown) => e);
    expect(status(tooLarge)).toBe(402);
    expect((tooLarge as HttpException).getResponse()).toMatchObject({
      code: 'plan_limit',
      measure: 'upload_bytes',
      plan: 'pro',
    });
    expect(b.store.usage).toEqual([]);
    expect(b.store.recordings).toEqual([]);
  });

  it('refuses with the plan’s sentence when the month’s recordings are used, and stores nothing', async () => {
    const b = bench();
    chatAccess(b);
    b.store.usage.push({
      user_id: 'noether',
      measure: 'audio_recordings',
      period: new Date(Date.UTC(2026, 10, 1)),
      used: 100,
    });
    const refusal = await b.service
      .start('noether', input)
      .catch((e: unknown) => e);
    expect(status(refusal)).toBe(402);
    expect((refusal as HttpException).getResponse()).toMatchObject({
      code: 'plan_limit',
      measure: 'audio_recordings',
      limit: 100,
      used: 100,
      message: expect.stringContaining('all 100 audio recordings') as string,
    });
    expect(b.store.recordings).toEqual([]);
    expect(b.store.usage[0].used).toBe(100);
  });

  it('gives the count back when the recording could not be kept', async () => {
    const b = bench();
    chatAccess(b);
    (
      b.store.prisma.recording.create as unknown as jest.Mock
    ).mockRejectedValueOnce(new Error('the database is away'));
    await expect(b.service.start('noether', input)).rejects.toThrow(
      'the database is away',
    );
    expect(b.store.usage[0].used).toBe(0);
  });

  it('is closed to someone who cannot see the chat (404) and to a reader (403)', async () => {
    const b = bench();
    chatAccess(b, 'none');
    expect(
      status(await b.service.start('riemann', input).catch((e: unknown) => e)),
    ).toBe(404);
    chatAccess(b, 'read');
    expect(
      status(
        await b.service.start('kovalevskaya', input).catch((e: unknown) => e),
      ),
    ).toBe(403);
    expect(b.store.recordings).toEqual([]);
  });

  it('queues the file once it has arrived, tells the chat, and starts the work', async () => {
    const b = bench();
    chatAccess(b);
    const { recording } = await b.service.start('noether', input);
    const scheduled: string[] = [];
    b.service.schedule = (id) => scheduled.push(id);
    b.storage.objectSize.mockResolvedValue(2_100_000);
    const queued = await b.service.uploaded('noether', recording.id);
    expect(queued).toMatchObject({ status: 'queued', file_size: 2_100_000 });
    expect(queued.media_url).toContain('https://bucket.test/');
    expect(b.told()).toEqual([
      ['added', { title: 'Seminar on boundary terms', kind: 'audio' }],
    ]);
    expect(scheduled).toEqual([recording.id]);
    // Saying it again changes nothing.
    await b.service.uploaded('noether', recording.id);
    expect(scheduled).toEqual([recording.id]);
  });

  it('removes a file that is not what it said it was, with its recording, and gives the count back', async () => {
    const b = bench();
    chatAccess(b);
    const { recording } = await b.service.start('noether', input);
    b.storage.headBytes.mockResolvedValue(head.pdf);
    await expect(
      b.service.uploaded('noether', recording.id),
    ).rejects.toMatchObject({ message: NOT_MEDIA });
    expect(b.store.recordings).toEqual([]);
    expect(b.store.usage[0].used).toBe(0);
    expect(b.cleanup.remove).toHaveBeenCalledWith(
      [expect.stringContaining('usr_noether/chat_chat-1/') as string],
      'recording',
    );
    expect(b.live.recording).not.toHaveBeenCalled();
  });

  it('holds the file that arrived to the plan’s size, whatever size was declared', async () => {
    const b = bench();
    chatAccess(b);
    const { recording } = await b.service.start('noether', input);
    b.storage.objectSize.mockResolvedValue(80 * 1024 * 1024);
    const refusal = await b.service
      .uploaded('noether', recording.id)
      .catch((e: unknown) => e);
    expect(status(refusal)).toBe(402);
    expect(b.store.recordings).toEqual([]);
    expect(b.store.usage[0].used).toBe(0);
  });

  it('says so when the file never arrived, and removes an upload nobody finished after two hours', async () => {
    const b = bench();
    chatAccess(b);
    const { recording } = await b.service.start('noether', input);
    b.storage.objectSize.mockResolvedValue(null);
    await expect(
      b.service.uploaded('noether', recording.id),
    ).rejects.toMatchObject({
      message: 'The file did not arrive. Try the upload again.',
    });
    expect(b.store.recordings).toHaveLength(1);
    expect(
      await b.service.discardStaleUploads(new Date(Date.now() + 60 * MIN)),
    ).toBe(0);
    expect(
      await b.service.discardStaleUploads(new Date(Date.now() + 121 * MIN)),
    ).toBe(1);
    expect(b.store.recordings).toEqual([]);
    expect(b.store.usage[0].used).toBe(0);
  });

  it('lets only the person uploading stop their upload, which removes it outright', async () => {
    const b = bench();
    chatAccess(b);
    const { recording } = await b.service.start('noether', input);
    expect(await b.service.cancelUpload('gauss', recording.id)).toBe(false);
    expect(await b.service.cancelUpload('noether', recording.id)).toBe(true);
    expect(b.store.recordings).toEqual([]);
    expect(b.store.usage[0].used).toBe(0);
  });
});

describe('transcribing in the background', () => {
  it('transcribes piece by piece in order, adds each piece’s passages as it is done, and tells the chat as it goes', async () => {
    const b = bench();
    const row = b.store.add({ duration_ms: 12 * MIN });
    await run(b, row.id);
    expect(b.store.pieces.map((p) => [p.piece_index, p.status])).toEqual([
      [0, 'done'],
      [1, 'done'],
      [2, 'done'],
    ]);
    expect(row).toMatchObject({
      status: 'ready',
      pieces_total: 3,
      pieces_done: 3,
      transcriber: 'test',
      language: 'en',
      claimed_at: null,
      claimed_by: null,
      error: null,
    });
    expect(row.ready_at).toBeInstanceOf(Date);
    // Passages are numbered in order across the pieces, and each lies inside its piece.
    expect(b.store.passages.map((p) => p.passage_index)).toEqual(
      b.store.passages.map((_, i) => i),
    );
    const starts = b.store.passages.map((p) => p.start_ms as number);
    expect([...starts].sort((x, y) => x - y)).toEqual(starts);
    expect(String(b.store.passages[0].text)).toContain(TEST_NOTICE);
    expect(
      b.told().map(([change, extra]) => [change, extra.pieces_done]),
    ).toEqual([
      ['progress', 1],
      ['progress', 2],
      ['progress', 3],
      ['ready', 3],
    ]);
    expect(b.notify.recordingRead).toHaveBeenCalledWith({
      recordingId: row.id,
      ok: true,
    });
    expect(b.store.usage).toEqual([]);
  });

  it('uses what the file itself says about its length and its pauses when the service can read it', async () => {
    const media = scriptedMedia({
      probe: () =>
        Promise.resolve({
          durationMs: 11 * MIN,
          hasAudio: true,
          hasVideo: false,
          width: null,
          height: null,
          cuts: [4 * MIN + 55_000],
        }),
    });
    const b = bench({ media });
    const row = b.store.add({ duration_ms: 12 * MIN });
    await run(b, row.id);
    expect(row.duration_ms).toBe(11 * MIN);
    expect(b.store.pieces.map((p) => p.end_ms)).toEqual([
      4 * MIN + 55_000,
      9 * MIN + 55_000,
      11 * MIN,
    ]);
    expect(
      media.transcribe.mock.calls.map((c: unknown[]) => [c[1], c[2], c[3]]),
    ).toEqual([
      [0, 4 * MIN + 55_000, false],
      [4 * MIN + 55_000, 9 * MIN + 55_000, false],
      [9 * MIN + 55_000, 11 * MIN, false],
    ]);
  });

  it('tries a failing piece three times, then reports the recording failed and keeps what was transcribed', async () => {
    const transcribe = jest.fn(
      (_url: unknown, startMs: number, endMs: number) =>
        startMs === 5 * MIN
          ? Promise.reject(new MediaError('failed'))
          : Promise.resolve({
              ...testTranscript(startMs, endMs, false),
              timed: true,
              transcriber: 'speech',
            }),
    );
    const b = bench({ media: scriptedMedia({ transcribe }) });
    const row = b.store.add({ duration_ms: 12 * MIN });
    await run(b, row.id);
    expect(transcribe).toHaveBeenCalledTimes(1 + 3);
    expect(row).toMatchObject({
      status: 'failed',
      error: FAILURES.failed,
      pieces_done: 1,
      claimed_by: null,
    });
    expect(b.store.pieces.map((p) => p.status)).toEqual([
      'done',
      'failed',
      'pending',
    ]);
    expect(b.store.passages.length).toBeGreaterThan(0);
    expect(b.told().at(-1)).toEqual([
      'failed',
      { status: 'failed', error: FAILURES.failed },
    ]);
    expect(b.notify.recordingRead).toHaveBeenCalledWith({
      recordingId: row.id,
      ok: false,
    });
    // Part of it was transcribed, so the count stays.
    expect(row.usage_amount).toBe(1);
  });

  it('gives the count back when nothing at all was transcribed', async () => {
    const b = bench({
      media: scriptedMedia({
        transcribe: jest.fn().mockRejectedValue(new MediaError('unavailable')),
      }),
    });
    b.store.usage.push({
      user_id: 'noether',
      measure: 'audio_recordings',
      period: new Date(Date.UTC(2026, 10, 1)),
      used: 4,
    });
    const row = b.store.add({ duration_ms: 4 * MIN });
    await run(b, row.id);
    expect(row).toMatchObject({
      status: 'failed',
      error: FAILURES.unavailable,
      usage_amount: 0,
    });
    expect(b.store.usage[0].used).toBe(3);
  });

  it('does not retry a file the service cannot read', async () => {
    const transcribe = jest
      .fn()
      .mockRejectedValue(new MediaError('unreadable'));
    const b = bench({ media: scriptedMedia({ transcribe }) });
    const row = b.store.add({ duration_ms: 4 * MIN });
    await run(b, row.id);
    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(row.error).toBe(FAILURES.unreadable);
  });

  it('goes on from the piece that failed when it is tried again, taking the count again when it was given back', async () => {
    let down = true;
    const transcribe = jest.fn(
      (_url: unknown, startMs: number, endMs: number) =>
        down
          ? Promise.reject(new MediaError('unavailable'))
          : Promise.resolve({
              ...testTranscript(startMs, endMs, false),
              timed: true,
              transcriber: 'speech',
            }),
    );
    const b = bench({ media: scriptedMedia({ transcribe }) });
    const prisma = b.store.prisma as unknown as {
      chat: { findUnique: jest.Mock };
    };
    prisma.chat = {
      findUnique: jest.fn().mockResolvedValue({
        id: 'chat-1',
        created_by: 'noether',
        project_id: null,
        deleted_at: null,
        participants: [],
        project: null,
      }),
    };
    b.store.usage.push({
      user_id: 'noether',
      measure: 'audio_recordings',
      period: new Date(Date.UTC(2026, 10, 1)),
      used: 1,
    });
    const row = b.store.add({ duration_ms: 12 * MIN });
    await run(b, row.id);
    expect(row).toMatchObject({ status: 'failed', usage_amount: 0 });
    expect(b.store.usage[0].used).toBe(0);
    down = false;
    transcribe.mockClear();
    const again = await b.service.retry('noether', row.id as string);
    expect(again.status).toBe('queued');
    await b.worker.settled(row.id as string);
    expect(row).toMatchObject({
      status: 'ready',
      pieces_done: 3,
      usage_amount: 1,
    });
    expect(b.store.usage[0].used).toBe(1);
    expect(transcribe).toHaveBeenCalledTimes(3);
    await expect(
      b.service.retry('noether', row.id as string),
    ).rejects.toMatchObject({
      message: 'This recording is not waiting to be tried again',
    });
  });

  it('fails with the plan’s own sentence when a count given back cannot be taken again', async () => {
    const b = bench();
    b.store.usage.push({
      user_id: 'noether',
      measure: 'audio_recordings',
      period: new Date(Date.UTC(2026, 10, 1)),
      used: 100,
    });
    const row = b.store.add({ usage_amount: 0 });
    await run(b, row.id);
    expect(row.status).toBe('failed');
    expect(String(row.error)).toContain('all 100 audio recordings');
    expect(b.store.passages).toEqual([]);
    expect(b.store.usage[0].used).toBe(100);
  });

  it('counts a video by the length the file has, taking or giving back the difference from what the browser said', async () => {
    const longer = bench({
      media: scriptedMedia({
        probe: () =>
          Promise.resolve({
            durationMs: 200_000,
            hasAudio: true,
            hasVideo: true,
            width: 1280,
            height: 720,
            cuts: [],
          }),
      }),
    });
    longer.store.usage.push({
      user_id: 'noether',
      measure: 'video_seconds',
      period: new Date(Date.UTC(2026, 10, 1)),
      used: 100,
    });
    const row = longer.store.add({
      kind: 'video',
      duration_ms: 100_000,
      usage_measure: 'video_seconds',
      usage_amount: 100,
      stills_status: 'pending',
    });
    await run(longer, row.id);
    expect(row).toMatchObject({
      status: 'ready',
      usage_amount: 200,
      width: 1280,
      height: 720,
    });
    expect(longer.store.usage[0].used).toBe(200);

    const shorter = bench({
      media: scriptedMedia({
        probe: () =>
          Promise.resolve({
            durationMs: 60_000,
            hasAudio: true,
            hasVideo: true,
            width: 640,
            height: 360,
            cuts: [],
          }),
      }),
    });
    shorter.store.usage.push({
      user_id: 'noether',
      measure: 'video_seconds',
      period: new Date(Date.UTC(2026, 10, 1)),
      used: 100,
    });
    const short = shorter.store.add({
      kind: 'video',
      duration_ms: 100_000,
      usage_measure: 'video_seconds',
      usage_amount: 100,
      stills_status: 'pending',
    });
    await run(shorter, short.id);
    expect(short.usage_amount).toBe(60);
    expect(shorter.store.usage[0].used).toBe(60);
  });

  it('fails a video longer than the plan has left once the file says how long it is, and gives the count back', async () => {
    const b = bench({
      media: scriptedMedia({
        probe: () =>
          Promise.resolve({
            durationMs: 11 * 3_600_000,
            hasAudio: true,
            hasVideo: true,
            width: 1280,
            height: 720,
            cuts: [],
          }),
      }),
    });
    b.store.usage.push({
      user_id: 'noether',
      measure: 'video_seconds',
      period: new Date(Date.UTC(2026, 10, 1)),
      used: 60,
    });
    const row = b.store.add({
      kind: 'video',
      duration_ms: 60_000,
      usage_measure: 'video_seconds',
      usage_amount: 60,
      stills_status: 'pending',
    });
    await run(b, row.id);
    expect(row).toMatchObject({
      status: 'failed',
      error:
        'This video is 11 hours long, more than your plan has left this month',
      usage_amount: 0,
    });
    expect(b.store.usage[0].used).toBe(0);
    expect(b.store.pieces).toEqual([]);
  });

  it('holds the file itself to the longest a recording may be, whatever length the browser said: an audio recording counts as one however long it is', async () => {
    const media = scriptedMedia({
      probe: () =>
        Promise.resolve({
          durationMs: 40 * 60 * MIN,
          hasAudio: true,
          hasVideo: false,
          width: null,
          height: null,
          cuts: [],
        }),
    });
    const b = bench({ media });
    // Declared as two minutes when it was started, so it passed the eight-hour limit there.
    const row = b.store.add({ duration_ms: 2 * MIN });
    await run(b, row.id);
    expect(row).toMatchObject({
      status: 'failed',
      error:
        'This recording is 40 hours long, and a recording can be up to 8 hours',
      usage_amount: 0,
    });
    expect(b.store.pieces).toEqual([]);
    expect(media.transcribe).not.toHaveBeenCalled();
  });

  it('fails a file with no sound, and in production a file the service cannot describe', async () => {
    const silent = bench({
      media: scriptedMedia({
        probe: () =>
          Promise.resolve({
            durationMs: 60_000,
            hasAudio: false,
            hasVideo: true,
            width: 1,
            height: 1,
            cuts: [],
          }),
      }),
    });
    const row = silent.store.add();
    await run(silent, row.id);
    expect(row).toMatchObject({
      status: 'failed',
      error: FAILURES.silent,
      usage_amount: 0,
    });

    const production = bench({ media: scriptedMedia({ production: true }) });
    const other = production.store.add();
    await run(production, other.id);
    expect(other).toMatchObject({
      status: 'failed',
      error: FAILURES.unavailable,
    });
    expect(production.store.pieces).toEqual([]);
  });

  it('marks a recording with no speech ready, with nothing transcribed and the count given back', async () => {
    const b = bench({
      media: scriptedMedia({
        transcribe: jest.fn().mockResolvedValue({
          segments: [],
          language: null,
          timed: true,
          transcriber: 'speech',
        }),
      }),
    });
    b.store.usage.push({
      user_id: 'noether',
      measure: 'audio_recordings',
      period: new Date(Date.UTC(2026, 10, 1)),
      used: 1,
    });
    const row = b.store.add({ duration_ms: 30_000 });
    await run(b, row.id);
    expect(row).toMatchObject({ status: 'ready', usage_amount: 0 });
    expect(b.store.passages).toEqual([]);
    expect(b.store.usage[0].used).toBe(0);
  });

  it('never logs a word of the transcript or the address of the file', async () => {
    const logged: string[] = [];
    const spies = (['log', 'warn', 'error', 'debug'] as const).map((level) =>
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation((...args: unknown[]) => {
          logged.push(args.map(String).join(' '));
        }),
    );
    try {
      const transcribe = jest.fn(
        (_url: unknown, startMs: number, endMs: number) =>
          startMs > 0
            ? Promise.reject(
                new Error(
                  `could not read https://bucket.test/a.webm?${ADDRESS_SECRET}`,
                ),
              )
            : Promise.resolve({
                ...testTranscript(startMs, endMs, false),
                timed: true,
                transcriber: 'speech',
              }),
      );
      const b = bench({ media: scriptedMedia({ transcribe }) });
      const row = b.store.add({ duration_ms: 12 * MIN });
      await run(b, row.id);
      expect(row.status).toBe('failed');
      expect(logged.length).toBeGreaterThan(0);
      for (const line of logged) {
        expect(line).not.toContain('secret-4be1');
        expect(line).not.toContain('bucket.test');
        expect(line).not.toContain('Hilbert');
        expect(line).not.toContain('Noetherian');
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});

describe('several copies of the backend', () => {
  it('lets one copy hold a recording: the other finds it taken and does nothing', async () => {
    const store = recordingStore();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const slow = scriptedMedia({
      transcribe: jest.fn(
        async (_url: unknown, startMs: number, endMs: number) => {
          await gate;
          return {
            ...testTranscript(startMs, endMs, false),
            timed: true,
            transcriber: 'speech' as const,
          };
        },
      ),
    });
    const one = bench({ store, media: slow });
    const other = scriptedMedia({});
    const two = bench({ store, media: other });
    const row = store.add({ duration_ms: 4 * MIN });
    one.worker.schedule(row.id as string);
    await new Promise((r) => setTimeout(r, 20));
    expect(row.claimed_by).toBe(one.worker.instance);
    await run(two, row.id);
    expect(other.transcribe.mock.calls).toEqual([]);
    release();
    await one.worker.settled(row.id as string);
    expect(row).toMatchObject({ status: 'ready', pieces_done: 1 });
    expect(store.passages.map((p) => p.passage_index)).toEqual(
      store.passages.map((_, i) => i),
    );
  });

  it('takes over a recording whose holder stopped renewing, and goes on from the first piece not done', async () => {
    const store = recordingStore();
    const row = store.add({
      duration_ms: 12 * MIN,
      status: 'transcribing',
      pieces_total: 3,
      pieces_done: 1,
      claimed_by: 'a-copy-that-restarted',
      claimed_at: new Date(Date.now() - LEASE_MS - 1_000),
      attempts: 1,
    });
    store.pieces.push(
      {
        recording_id: row.id,
        piece_index: 0,
        start_ms: 0,
        end_ms: 5 * MIN,
        status: 'done',
        attempts: 1,
        error: null,
        stills_done: false,
      },
      {
        recording_id: row.id,
        piece_index: 1,
        start_ms: 5 * MIN,
        end_ms: 10 * MIN,
        status: 'pending',
        attempts: 0,
        error: null,
        stills_done: false,
      },
      {
        recording_id: row.id,
        piece_index: 2,
        start_ms: 10 * MIN,
        end_ms: 12 * MIN,
        status: 'pending',
        attempts: 0,
        error: null,
        stills_done: false,
      },
    );
    store.passages.push({
      recording_id: row.id,
      passage_index: 0,
      start_ms: 0,
      end_ms: 30_000,
      text: 'Already here.',
      speaker: null,
      sentences: [],
      word_count: 2,
    });
    const media = scriptedMedia({});
    const b = bench({ store, media });
    expect(await b.worker.sweep()).toBe(1);
    await b.worker.settled(row.id as string);
    expect(media.probe.mock.calls).toEqual([]);
    expect(media.transcribe.mock.calls.map((c: unknown[]) => c[1])).toEqual([
      5 * MIN,
      10 * MIN,
    ]);
    expect(row).toMatchObject({ status: 'ready', pieces_done: 3, attempts: 2 });
    expect(store.passages[0].text).toBe('Already here.');
    expect(store.passages.map((p) => p.passage_index)).toEqual(
      store.passages.map((_, i) => i),
    );
  });

  it('leaves a recording alone while its holder’s lease is fresh', async () => {
    const store = recordingStore();
    const row = store.add({
      status: 'transcribing',
      claimed_by: 'another-copy',
      claimed_at: new Date(Date.now() - 30_000),
    });
    const media = scriptedMedia({});
    const b = bench({ store, media });
    expect(await b.worker.sweep()).toBe(0);
    await run(b, row.id);
    expect(media.transcribe.mock.calls).toEqual([]);
    expect(row.claimed_by).toBe('another-copy');
  });

  it('stops when it loses the recording part way, and stores a piece another copy finished only once', async () => {
    const store = recordingStore();
    const row = store.add({ duration_ms: 12 * MIN });
    const transcribe = jest.fn(
      (_url: unknown, startMs: number, endMs: number) => {
        // Another copy takes the recording while this one is on its first piece, and finishes that piece itself.
        if (startMs === 0) {
          row.claimed_by = 'another-copy';
          const piece = store.pieces.find((p) => p.piece_index === 0)!;
          piece.status = 'done';
          store.passages.push({
            recording_id: row.id,
            passage_index: 0,
            start_ms: 0,
            end_ms: 1,
            text: 'Theirs.',
            speaker: null,
            sentences: [],
            word_count: 1,
          });
        }
        return Promise.resolve({
          ...testTranscript(startMs, endMs, false),
          timed: true,
          transcriber: 'speech' as const,
        });
      },
    );
    const b = bench({ store, media: scriptedMedia({ transcribe }) });
    await run(b, row.id);
    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(store.passages.map((p) => p.text)).toEqual(['Theirs.']);
    expect(row).toMatchObject({
      status: 'transcribing',
      claimed_by: 'another-copy',
    });
  });

  it('does not work on a recording in the trash, gives its count back when nothing of it was transcribed, and goes on when it is restored', async () => {
    const b = bench();
    b.worker.onModuleInit();
    b.store.usage.push({
      user_id: 'noether',
      measure: 'audio_recordings',
      period: new Date(Date.UTC(2026, 10, 1)),
      used: 1,
    });
    const row = b.store.add({
      duration_ms: 4 * MIN,
      deleted_at: new Date(),
      deleted_by: 'noether',
    });
    await TrashService.recordingHook?.trashed(row.id as string);
    expect(row.usage_amount).toBe(0);
    expect(b.store.usage[0].used).toBe(0);
    expect(await b.worker.sweep()).toBe(0);
    await run(b, row.id);
    expect(row.status).toBe('queued');
    row.deleted_at = null;
    TrashService.recordingHook?.restored(row.id as string);
    await b.worker.settled(row.id as string);
    expect(row).toMatchObject({ status: 'ready', usage_amount: 1 });
    expect(b.store.usage[0].used).toBe(1);
    TrashService.recordingHook = null;
  });
});

describe('a video’s stills', () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);
  const video = {
    kind: 'video',
    mime_type: 'video/mp4',
    duration_ms: 8 * MIN,
    stills_status: 'pending',
    usage_measure: 'video_seconds',
    usage_amount: 480,
    s3_key: 'test/recordings/usr_noether/chat_chat-1/1_recording.mp4',
  };
  const seen = () =>
    Promise.resolve({
      durationMs: 8 * MIN,
      hasAudio: true,
      hasVideo: true,
      width: 1280,
      height: 720,
      cuts: [],
    });

  it('takes them a piece at a time once the transcript is ready, and keeps each beside the video', async () => {
    const stills = jest.fn((_url: string, startMs: number) =>
      Promise.resolve(
        startMs === 0
          ? [
              { atMs: 0, width: 960, height: 540, jpeg },
              { atMs: 96_000, width: 960, height: 540, jpeg },
            ]
          : [{ atMs: 400_000, width: 960, height: 540, jpeg }],
      ),
    );
    const b = bench({ media: scriptedMedia({ probe: seen, stills }) });
    const row = b.store.add(video);
    await run(b, row.id);
    expect(row).toMatchObject({ status: 'ready', stills_status: 'ready' });
    expect(b.store.stills.map((s) => [s.at_ms, s.s3_key])).toEqual([
      [0, `${video.s3_key}.stills/000000000.jpg`],
      [96_000, `${video.s3_key}.stills/000096000.jpg`],
      [400_000, `${video.s3_key}.stills/000400000.jpg`],
    ]);
    expect(b.storage.uploadFile).toHaveBeenCalledTimes(3);
    expect(b.storage.uploadFile).toHaveBeenCalledWith(
      `${video.s3_key}.stills/000096000.jpg`,
      jpeg,
      'image/jpeg',
    );
    expect(b.store.pieces.every((p) => p.stills_done)).toBe(true);
    // The transcript was announced ready before any still was taken.
    const changes = b.told().map(([change]) => change);
    expect(changes.indexOf('ready')).toBeLessThan(changes.indexOf('stills'));
    expect(b.told().at(-1)).toEqual(['stills', { stills_status: 'ready' }]);
  });

  it('keeps the video without stills where there is no service to take them, or the service has no tools for frames', async () => {
    const none = bench();
    const row = none.store.add(video);
    await run(none, row.id);
    expect(row).toMatchObject({
      status: 'ready',
      stills_status: 'unavailable',
    });
    expect(none.store.stills).toEqual([]);

    const toolless = bench({
      media: scriptedMedia({
        probe: seen,
        stills: jest
          .fn()
          .mockRejectedValue(
            new MediaError('unavailable', 'media_tools_missing'),
          ),
      }),
    });
    const other = toolless.store.add(video);
    await run(toolless, other.id);
    expect(other).toMatchObject({
      status: 'ready',
      stills_status: 'unavailable',
    });
  });

  it('leaves the stills for the next sweep when the service is away for a moment, and takes them then', async () => {
    let away = true;
    const stills = jest.fn(() =>
      away
        ? Promise.reject(new MediaError('unavailable'))
        : Promise.resolve([{ atMs: 0, width: 960, height: 540, jpeg }]),
    );
    const b = bench({ media: scriptedMedia({ probe: seen, stills }) });
    const row = b.store.add(video);
    await run(b, row.id);
    expect(row).toMatchObject({
      status: 'ready',
      stills_status: 'pending',
      claimed_by: null,
    });
    away = false;
    expect(await b.worker.sweep()).toBe(1);
    await b.worker.settled(row.id as string);
    expect(row.stills_status).toBe('ready');
    expect(b.store.stills).toHaveLength(1);
  });

  it('takes no stills from an audio recording, or from a video file with no picture', async () => {
    const stills = jest.fn();
    const b = bench({
      media: scriptedMedia({
        stills,
        probe: () =>
          Promise.resolve({
            durationMs: 60_000,
            hasAudio: true,
            hasVideo: false,
            width: null,
            height: null,
            cuts: [],
          }),
      }),
    });
    const row = b.store.add({
      ...video,
      duration_ms: 60_000,
      usage_amount: 60,
    });
    await run(b, row.id);
    expect(row).toMatchObject({ status: 'ready', stills_status: 'none' });
    expect(stills).not.toHaveBeenCalled();
  });
});

describe("giving a browser's recording its seek index", () => {
  const recorded = { source: 'recorded', seek_status: 'pending' };
  const seekable = (
    answer: () => Promise<{ bytes: number; durationMs: number }>,
  ) => {
    const media = scriptedMedia({}) as unknown as MediaClient & {
      seekable: jest.Mock;
      transcribe: jest.Mock;
    };
    media.seekable = jest.fn(answer);
    return media;
  };

  it('marks a recording made in the browser as waiting for it, and an uploaded file as not needing it', async () => {
    const b = bench();
    (b.store.prisma as unknown as { chat: unknown }).chat = {
      findUnique: jest.fn().mockResolvedValue({
        id: 'chat-1',
        created_by: 'noether',
        project_id: null,
        deleted_at: null,
        participants: [],
        project: null,
      }),
    };
    const input = {
      chat_id: 'chat-1',
      file_name: 'Lecture.webm',
      mime_type: 'audio/webm;codecs=opus',
      file_size: 2_000_000,
      duration_ms: 20 * MIN,
    };
    await b.service.start('noether', { ...input, source: 'recorded' });
    await b.service.start('noether', { ...input, source: 'upload' });
    await b.service.start('noether', {
      ...input,
      source: 'recorded',
      mime_type: 'audio/mp4',
      file_name: 'Lecture.m4a',
    });
    expect(b.store.recordings.map((r) => r.seek_status)).toEqual([
      'pending',
      'none',
      'none',
    ]);
  });

  it('has the file written again in place before it is transcribed, keeps its new size, and tells the chat so a player reads it again', async () => {
    const media = seekable(() =>
      Promise.resolve({ bytes: 1_004_096, durationMs: 12 * MIN }),
    );
    const b = bench({ media });
    const row = b.store.add({ ...recorded, duration_ms: 12 * MIN });
    await run(b, row.id);
    expect(media.seekable).toHaveBeenCalledTimes(1);
    const [from, to, type] = media.seekable.mock.calls[0] as string[];
    // Read from and written back to the same stored file.
    expect(from).toContain(String(row.s3_key));
    expect(to).toBe(`https://bucket.test/${String(row.s3_key)}?put`);
    expect(type).toBe('audio/webm');
    expect(row).toMatchObject({
      seek_status: 'ready',
      file_size: 1_004_096,
      status: 'ready',
    });
    expect(media.seekable.mock.invocationCallOrder[0]).toBeLessThan(
      media.transcribe.mock.invocationCallOrder[0],
    );
    expect(b.told().map(([change]) => change)).toContain('seekable');
  });

  it('leaves the recording as it is when the service has no ffmpeg or cannot read the file, and still transcribes it', async () => {
    for (const failure of [
      new MediaError('unavailable', 'media_tools_missing'),
      new MediaError('unreadable'),
    ]) {
      const media = seekable(() => Promise.reject(failure));
      const b = bench({ media });
      const row = b.store.add({ ...recorded });
      await run(b, row.id);
      expect(row).toMatchObject({
        seek_status: 'unavailable',
        status: 'ready',
        file_size: 1_000_000,
      });
      expect(b.told().map(([change]) => change)).not.toContain('seekable');
      // Asked once, never again.
      await run(b, row.id);
      expect(media.seekable).toHaveBeenCalledTimes(1);
    }
  });

  it('tries again on a later run when the service could not be reached, and gives up after the tries a recording gets', async () => {
    let down = true;
    const media = seekable(() =>
      down
        ? Promise.reject(new MediaError('unavailable'))
        : Promise.resolve({ bytes: 900_000, durationMs: 0 }),
    );
    const b = bench({ media });
    const row = b.store.add({ ...recorded });
    await run(b, row.id);
    // The transcript did not wait for it.
    expect(row).toMatchObject({ status: 'ready', seek_status: 'pending' });
    expect(await b.worker.sweep()).toBe(1);
    await b.worker.settled(String(row.id));
    expect(row.seek_status).toBe('pending');
    down = false;
    await run(b, row.id);
    expect(row).toMatchObject({ seek_status: 'ready', file_size: 900_000 });
    expect(await b.worker.sweep()).toBe(0);

    down = true;
    const other = b.store.add({ ...recorded, status: 'ready', attempts: 12 });
    await run(b, other.id);
    expect(other.seek_status).toBe('unavailable');
  });

  it('does not ask on a development machine with no service, and never transcribes a failed recording again for it', async () => {
    const media = scriptedMedia({
      reachable: false,
    }) as unknown as MediaClient & {
      seekable: jest.Mock;
      transcribe: jest.Mock;
    };
    media.seekable = jest.fn();
    const b = bench({ media });
    const row = b.store.add({ ...recorded, status: 'failed', error: 'x' });
    await run(b, row.id);
    expect(media.seekable).not.toHaveBeenCalled();
    expect(row).toMatchObject({ seek_status: 'unavailable', status: 'failed' });
    expect(media.transcribe).not.toHaveBeenCalled();
  });
});
