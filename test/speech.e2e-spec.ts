import { INestApplication, Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { EmailService } from '../src/common/email/email.service';
import { PrismaService } from '../src/prisma/prisma.service';
import {
  DICTATION_PER_MINUTE,
  MAX_DICTATION_BYTES,
} from '../src/speech/speech.limits';

/**
 * Dictation through the whole app (the sign-in guard, the per-person limit, the upload, the checks, the answer), with a fake database and no speech service: outside production with no service address set, the test transcriber answers, so nothing here leaves the process.
 */

type Mocks = Record<string, Record<string, jest.Mock>> & {
  $queryRaw: jest.Mock;
};

/** Every model method is a jest.fn resolving to null, as in security.e2e-spec.ts. */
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
  },
  gauss: {
    id: '5f0c8f6e-6f0a-4c59-9a43-0d7c1b7f3a11',
    email: 'gauss@axya.org',
    username: 'gauss',
    full_name: 'Carl Friedrich Gauss',
  },
};

type Refusal = { message: string; code?: string; retry_after?: number };
const refusal = (response: { body: unknown }) => response.body as Refusal;

/** A WebM file's first bytes, padded: enough to be taken as a recording. */
const webm = (size = 4096) =>
  Buffer.concat([
    Buffer.from([0x1a, 0x45, 0xdf, 0xa3]),
    Buffer.alloc(size - 4, 7),
  ]);

describe('Dictation (e2e, no database, no speech service)', () => {
  let app: INestApplication<App>;
  let prisma: Mocks;
  let jwt: JwtService;
  const saved = process.env.PYTHON_SERVER_URL;

  beforeAll(async () => {
    delete process.env.PYTHON_SERVER_URL;
    prisma = fakePrisma();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue(prisma)
      .overrideProvider(EmailService)
      .useValue({ send: jest.fn().mockResolvedValue(true) })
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

  const as = (who: keyof typeof people) => {
    const person = people[who];
    prisma.user.findUnique.mockResolvedValue(person);
    return `Bearer ${jwt.sign({ sub: person.id, email: person.email, username: person.username, typ: 'access' }, { expiresIn: 60 })}`;
  };
  const dictate = (who: keyof typeof people) =>
    request(app.getHttpServer())
      .post('/speech/transcribe')
      .set('Authorization', as(who));

  it('is closed to someone who is not signed in', async () => {
    const response = await request(app.getHttpServer())
      .post('/speech/transcribe')
      .attach('audio', webm(), {
        filename: 'dictation.webm',
        contentType: 'audio/webm',
      });
    expect(response.status).toBe(401);
  });

  it('answers a signed-in person with the test transcript, marked as such', async () => {
    const response = await dictate('gauss')
      .field('duration_ms', '8000')
      .attach('audio', webm(), {
        filename: 'dictation.webm',
        contentType: 'audio/webm;codecs=opus',
      });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      text: 'Test transcript of a 8 second recording. No speech service is set up here, so these words are scripted. Let f be continuous on the closed interval from a to b.',
      language: 'en',
      duration_ms: 8000,
      transcriber: 'test',
    });
  });

  it('refuses a request without a clip, a file that is not audio, and a clip that is too long', async () => {
    const empty = await dictate('gauss').field('duration_ms', '2000');
    expect(empty.status).toBe(400);
    expect(refusal(empty).message).toBe('No audio was sent');

    const pdf = await dictate('gauss').attach(
      'audio',
      Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(2048, 1)]),
      { filename: 'paper.pdf', contentType: 'application/pdf' },
    );
    expect(pdf.status).toBe(415);

    const long = await dictate('gauss')
      .field('duration_ms', String(11 * 60_000))
      .attach('audio', webm(), {
        filename: 'dictation.webm',
        contentType: 'audio/webm',
      });
    expect(long.status).toBe(413);
    expect(refusal(long).message).toBe('Dictation stops at 5 minutes');
  });

  it('refuses a clip over the size limit', async () => {
    const response = await dictate('gauss').attach(
      'audio',
      webm(MAX_DICTATION_BYTES + 4096),
      { filename: 'dictation.webm', contentType: 'audio/webm' },
    );
    expect(response.status).toBe(413);
  });

  it('writes neither the audio nor the words to a log', async () => {
    const lines: string[] = [];
    const spies = (['log', 'warn', 'error', 'debug', 'verbose'] as const).map(
      (level) =>
        jest
          .spyOn(Logger.prototype, level)
          .mockImplementation((...args: unknown[]) => {
            lines.push(args.map((a) => String(a)).join(' '));
          }),
    );
    const out = jest
      .spyOn(process.stdout, 'write')
      .mockImplementation((chunk: unknown) => {
        lines.push(String(chunk));
        return true;
      });
    const response = await dictate('gauss')
      .field('duration_ms', '8000')
      .attach('audio', webm(), {
        filename: 'dictation.webm',
        contentType: 'audio/webm',
      });
    out.mockRestore();
    spies.forEach((spy) => spy.mockRestore());
    expect(response.status).toBe(200);
    const all = lines.join('\n');
    expect(all).not.toContain('Test transcript');
    expect(all).not.toContain('scripted');
    expect(all).not.toContain(webm().toString('latin1', 0, 16));
  });

  it('stops one person at 15 a minute before reading the upload, and leaves everyone else alone', async () => {
    let last = 200;
    let allowed = 0;
    for (let i = 0; i < DICTATION_PER_MINUTE.limit + 1; i++) {
      const response = await dictate('noether')
        .field('duration_ms', '1000')
        .attach('audio', webm(), {
          filename: 'dictation.webm',
          contentType: 'audio/webm',
        });
      last = response.status;
      if (response.status === 200) allowed++;
      else {
        expect(refusal(response).code).toBe('rate_limited');
        expect(refusal(response).retry_after).toBeGreaterThan(0);
        expect(refusal(response).message).toMatch(
          /^Dictation is paused for \d+ seconds$/,
        );
      }
    }
    expect(allowed).toBe(DICTATION_PER_MINUTE.limit);
    expect(last).toBe(429);
    const other = await dictate('gauss')
      .field('duration_ms', '1000')
      .attach('audio', webm(), {
        filename: 'dictation.webm',
        contentType: 'audio/webm',
      });
    expect(other.status).toBe(200);
  });
});
