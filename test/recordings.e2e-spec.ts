import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { EmailService } from '../src/common/email/email.service';
import { StorageService } from '../src/modules/storage/storage.service';
import { PrismaService } from '../src/prisma/prisma.service';

/**
 * Recordings through the whole app (the sign-in guard, the body checks, access to the chat, the plan, and the trash's routes), with a fake database, a fake bucket, and no speech service, so nothing here leaves the process.
 */

type Mocks = Record<string, Record<string, jest.Mock>> & {
  $queryRaw: jest.Mock;
};

/** Every model method is a jest.fn resolving to null, as in speech.e2e-spec.ts. */
function fakePrisma(): Mocks {
  const models: Record<string, unknown> = {
    $queryRaw: jest.fn().mockResolvedValue([{ ok: 1 }]),
  };
  const proxy: Mocks = new Proxy(models as Mocks, {
    get: (target, name) => {
      if (typeof name === 'symbol') return undefined;
      if (name in target) return target[name];
      if (
        name === 'then' ||
        name.startsWith('onModule') ||
        name.startsWith('$')
      ) {
        return undefined;
      }
      return (target[name] = new Proxy({} as Record<string, jest.Mock>, {
        get: (methods, method) =>
          typeof method === 'symbol'
            ? undefined
            : (methods[method] ??= jest.fn().mockResolvedValue(null)),
      }));
    },
  });
  return proxy;
}

const people = {
  noether: {
    id: '0b6f2c1e-8d1b-4a53-9a43-0d7c1b7f3a01',
    email: 'noether@axya.org',
    username: 'noether',
    full_name: 'Emmy Noether',
    subscription_tier: 'pro',
    subscription_status: 'active',
  },
  gauss: {
    id: '5f0c8f6e-6f0a-4c59-9a43-0d7c1b7f3a11',
    email: 'gauss@axya.org',
    username: 'gauss',
    full_name: 'Carl Friedrich Gauss',
    subscription_tier: 'free',
    subscription_status: 'active',
  },
  riemann: {
    id: '7a1d3e5c-2b4f-4d68-8a43-0d7c1b7f3a21',
    email: 'riemann@axya.org',
    username: 'riemann',
    full_name: 'Bernhard Riemann',
    subscription_tier: 'free',
    subscription_status: 'active',
  },
};

const CHAT = '9c2e4f6a-1b3d-4e5f-8a7b-0c1d2e3f4a5b';
const RECORDING = '3d5f7a9c-2e4b-4c6d-9e8f-1a2b3c4d5e6f';

type Refusal = {
  message: string | string[];
  code?: string;
  measure?: string;
  plan?: string;
  limit?: number;
  upgrade?: boolean;
};
const refusal = (response: { body: unknown }) => response.body as Refusal;

describe('Recordings (e2e, no database, no bucket, no speech service)', () => {
  let app: INestApplication<App>;
  let prisma: Mocks;
  let jwt: JwtService;
  const saved = process.env.PYTHON_SERVER_URL;
  const storage = {
    configured: true,
    presignPut: jest.fn((key: string) =>
      Promise.resolve(`https://bucket.test/${key}?put`),
    ),
    recordingKey: (userId: string, chatId: string, name: string) =>
      `test/recordings/usr_${userId}/chat_${chatId}/1_${name}`,
    generatePresignedViewUrl: jest.fn((key: string) =>
      Promise.resolve(`https://bucket.test/${key}?get`),
    ),
    getEnv: () => 'test',
    keyOfUrl: () => null,
    // The account has room for the recording (storage.service.ts `ensureRoom`).
    ensureRoom: jest.fn().mockResolvedValue([]),
  };

  beforeAll(async () => {
    delete process.env.PYTHON_SERVER_URL;
    prisma = fakePrisma();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue(prisma)
      .overrideProvider(EmailService)
      .useValue({ send: jest.fn().mockResolvedValue(true) })
      .overrideProvider(StorageService)
      .useValue(storage)
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
    jwt = app.get(JwtService);
  });

  afterAll(async () => {
    if (saved === undefined) delete process.env.PYTHON_SERVER_URL;
    else process.env.PYTHON_SERVER_URL = saved;
    await app.close();
  });

  /** The chat is noether's; gauss takes part in it; riemann has nothing to do with it. */
  const world = () => {
    prisma.chat.findUnique.mockImplementation(
      (args: {
        where: { id: string };
        select?: { participants?: { where: { user_id: string } } };
      }) =>
        Promise.resolve(
          args.where.id === CHAT
            ? {
                id: CHAT,
                created_by: people.noether.id,
                project_id: null,
                deleted_at: null,
                participants:
                  args.select?.participants?.where.user_id === people.gauss.id
                    ? [{ id: 'p1' }]
                    : [],
                project: null,
              }
            : null,
        ),
    );
  };
  const as = (who: keyof typeof people) => {
    const person = people[who];
    prisma.user.findUnique.mockResolvedValue(person);
    return `Bearer ${jwt.sign({ sub: person.id, email: person.email, username: person.username, typ: 'access' }, { expiresIn: 60 })}`;
  };
  const body = {
    chat_id: CHAT,
    file_name: 'Seminar on boundary terms.webm',
    mime_type: 'audio/webm;codecs=opus',
    file_size: 2_000_000,
    duration_ms: 20 * 60_000,
    source: 'recorded',
  };
  const start = (who: keyof typeof people, send: Record<string, unknown>) =>
    request(app.getHttpServer())
      .post('/recordings')
      .set('Authorization', as(who))
      .send(send);

  beforeEach(() => {
    world();
    prisma.planOverride.findUnique.mockResolvedValue(null);
    prisma.planUsage.updateMany.mockResolvedValue({ count: 1 });
    prisma.recording.create.mockImplementation(
      (args: { data: Record<string, unknown> }) =>
        Promise.resolve({
          id: RECORDING,
          created_at: new Date(),
          ready_at: null,
          error: null,
          width: null,
          height: null,
          pieces_total: 0,
          pieces_done: 0,
          transcriber: null,
          language: null,
          peaks: null,
          creator: null,
          ...args.data,
        }),
    );
  });

  it('is closed to someone who is not signed in', async () => {
    for (const [method, path] of [
      ['post', '/recordings'],
      ['get', `/recordings/chat/${CHAT}`],
      ['get', `/recordings/${RECORDING}`],
      ['get', `/recordings/${RECORDING}/transcript`],
      ['post', `/recordings/${RECORDING}/uploaded`],
      ['post', `/recordings/${RECORDING}/retry`],
      ['patch', `/recordings/${RECORDING}`],
      ['delete', `/recordings/${RECORDING}`],
    ] as const) {
      const response = await request(app.getHttpServer())[method](path);
      expect([path, response.status]).toEqual([path, 401]);
    }
  });

  it('starts a recording for someone who may write in the chat, and never shows the key in the bucket', async () => {
    const response = await start('noether', body);
    expect(response.status).toBe(201);
    const made = response.body as {
      recording: Record<string, unknown>;
      upload_url: string;
      upload_type: string;
    };
    expect(made.recording).toMatchObject({
      id: RECORDING,
      title: 'Seminar on boundary terms',
      kind: 'audio',
      source: 'recorded',
      status: 'uploading',
      media_url: null,
    });
    expect(made.recording).not.toHaveProperty('s3_key');
    expect(made.recording).not.toHaveProperty('usage_amount');
    expect(made.upload_url).toContain(
      `usr_${people.noether.id}/chat_${CHAT}/1_recording.webm`,
    );
    expect(made.upload_type).toBe('audio/webm');
  });

  it('answers 404 to someone who cannot see the chat, for every route', async () => {
    const outsider = await start('riemann', body);
    expect(outsider.status).toBe(404);
    expect(refusal(outsider).message).toBe(
      'That chat does not exist, or you do not have access to it.',
    );
    // The recording exists, in a chat riemann cannot see.
    prisma.recording.findUnique.mockResolvedValue({
      id: RECORDING,
      chat_id: CHAT,
      created_by: people.noether.id,
      title: 'Seminar',
      status: 'ready',
      deleted_at: null,
    });
    for (const [method, path] of [
      ['get', `/recordings/chat/${CHAT}`],
      ['get', `/recordings/${RECORDING}`],
      ['get', `/recordings/${RECORDING}/transcript`],
      ['post', `/recordings/${RECORDING}/retry`],
      ['delete', `/recordings/${RECORDING}`],
    ] as const) {
      const response = await request(app.getHttpServer())
        [method](path)
        .set('Authorization', as('riemann'));
      expect([path, response.status]).toEqual([path, 404]);
    }
    const rename = await request(app.getHttpServer())
      .patch(`/recordings/${RECORDING}`)
      .set('Authorization', as('riemann'))
      .send({ title: 'Mine now' });
    expect(rename.status).toBe(404);
    expect(prisma.recording.update).not.toHaveBeenCalled();
    prisma.recording.findUnique.mockResolvedValue(null);
  });

  it('hides a recording in the trash from everyone, its owner included', async () => {
    prisma.recording.findUnique.mockResolvedValue({
      id: RECORDING,
      chat_id: CHAT,
      created_by: people.noether.id,
      title: 'Seminar',
      status: 'ready',
      deleted_at: new Date(),
    });
    const response = await request(app.getHttpServer())
      .get(`/recordings/${RECORDING}/transcript`)
      .set('Authorization', as('noether'));
    expect(response.status).toBe(404);
    expect(refusal(response).message).toBe(
      'That recording does not exist, or you do not have access to it.',
    );
    prisma.recording.findUnique.mockResolvedValue(null);
  });

  it('lists only recordings that are in use and have arrived', async () => {
    prisma.recording.findMany.mockResolvedValue([]);
    const response = await request(app.getHttpServer())
      .get(`/recordings/chat/${CHAT}`)
      .set('Authorization', as('gauss'));
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ recordings: [], can_edit: true });
    const where = (
      prisma.recording.findMany.mock.calls.at(-1) as [
        { where: Record<string, unknown> },
      ]
    )[0].where;
    expect(where).toMatchObject({
      chat_id: CHAT,
      deleted_at: null,
      status: { not: 'uploading' },
    });
  });

  it('checks the body in plain sentences', async () => {
    const response = await start('noether', {
      chat_id: 'nope',
      file_name: '',
      mime_type: 'webm',
      file_size: 0,
      duration_ms: -5,
      source: 'phone',
      title: 'x'.repeat(201),
      peaks: ['loud'],
    });
    expect(response.status).toBe(400);
    expect(refusal(response).message).toEqual(
      expect.arrayContaining([
        'Say which chat the recording belongs to.',
        'Give the file a name.',
        'The file type must be a media type such as audio/webm.',
        'The file is empty.',
        'duration_ms must be a whole number of milliseconds.',
        'The source must be "recorded" or "upload".',
        'Keep the title under 200 characters.',
        'peaks must be numbers from 0 to 1.',
      ]),
    );
  });

  it('refuses a file that is not audio or video, one too short, and one too long, each in one sentence', async () => {
    const pdf = await start('noether', {
      ...body,
      mime_type: 'application/pdf',
    });
    expect(pdf.status).toBe(415);
    expect(refusal(pdf).message).toBe(
      'Axya transcribes audio (WebM, Ogg, M4A, MP3, WAV, FLAC) and video (MP4, WebM, MOV, MKV)',
    );
    const short = await start('noether', { ...body, duration_ms: 300 });
    expect(short.status).toBe(400);
    expect(refusal(short).message).toBe('That is too short to transcribe');
    const long = await start('noether', {
      ...body,
      duration_ms: 9 * 3_600_000,
    });
    expect(long.status).toBe(413);
    expect(refusal(long).message).toBe('A recording can be up to 8 hours long');
    const huge = await start('noether', {
      ...body,
      file_size: 300 * 1024 * 1024,
    });
    expect(huge.status).toBe(400);
    expect(refusal(huge).message).toEqual(['Files can be at most 200 MB.']);
  });

  it('stops a Free plan at its three audio recordings with the refusal the page already shows', async () => {
    prisma.planUsage.updateMany.mockResolvedValue({ count: 0 });
    prisma.planUsage.findUnique.mockResolvedValue({ used: 3 });
    prisma.recording.create.mockClear();
    const response = await start('gauss', body);
    expect(response.status).toBe(402);
    expect(refusal(response)).toMatchObject({
      code: 'plan_limit',
      measure: 'audio_recordings',
      plan: 'free',
      limit: 3,
      upgrade: true,
    });
    expect(refusal(response).message).toContain(
      'You have used all 3 audio recordings on the Free plan this month.',
    );
    expect(prisma.recording.create).not.toHaveBeenCalled();
    prisma.planUsage.findUnique.mockResolvedValue(null);
  });

  it('stops a Free plan at a file larger than it uploads, and at more video than it has left', async () => {
    const large = await start('gauss', {
      ...body,
      file_size: 11 * 1024 * 1024,
    });
    expect(large.status).toBe(402);
    expect(refusal(large)).toMatchObject({
      code: 'plan_limit',
      measure: 'upload_bytes',
    });

    prisma.planUsage.updateMany.mockResolvedValue({ count: 0 });
    prisma.planUsage.findUnique.mockResolvedValue({ used: 0 });
    const video = await start('gauss', {
      ...body,
      file_name: 'talk.mp4',
      mime_type: 'video/mp4',
      duration_ms: 5 * 60_000,
      source: 'upload',
    });
    expect(video.status).toBe(402);
    expect(refusal(video)).toMatchObject({
      code: 'plan_limit',
      measure: 'video_seconds',
      limit: 60,
    });
    expect(refusal(video).message).toContain(
      'This needs 5 minutes of video analysis, and the Free plan has 1 minute left this month.',
    );
    prisma.planUsage.findUnique.mockResolvedValue(null);
  });

  it('takes "recording" as a kind in the trash, and nothing made up', async () => {
    for (const model of ['project', 'chat', 'panel', 'pDF', 'recording'])
      prisma[model].findMany.mockResolvedValue([]);
    const restore = await request(app.getHttpServer())
      .post(`/trash/recording/${RECORDING}/restore`)
      .set('Authorization', as('noether'));
    expect(restore.status).toBe(404);
    expect(refusal(restore).message).toBe('That item is not in your trash.');
    const other = await request(app.getHttpServer())
      .post(`/trash/tape/${RECORDING}/restore`)
      .set('Authorization', as('noether'));
    expect(other.status).toBe(400);
    expect(refusal(other).message).toBe(
      'The kind must be chat, project, panel, paper, or recording.',
    );
  });
});
