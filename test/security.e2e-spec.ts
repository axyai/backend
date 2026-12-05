import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { EmailService } from '../src/common/email/email.service';
import { PrismaService } from '../src/prisma/prisma.service';

/**
 * Boots the whole app with a fake database and a fake mail service, and checks the protections that apply to every route: the global sign-in guard, the public routes, token types, the validation pipe, the rate limit, and the health probes. Nothing here connects to a database or sends mail.
 */

type Mocks = Record<string, Record<string, jest.Mock>> & {
  $queryRaw: jest.Mock;
};

/** Every model method is a jest.fn resolving to null. Lifecycle hooks and `then` are left undefined, so Nest does not try to connect and the object is never mistaken for a promise. */
function fakePrisma(): Mocks {
  const models: Record<string, unknown> = {
    $queryRaw: jest.fn().mockResolvedValue([{ ok: 1 }]),
    $transaction: jest.fn((work: unknown) =>
      typeof work === 'function'
        ? (work as (tx: unknown) => unknown)(proxy)
        : Promise.all(work as Promise<unknown>[]),
    ),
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

const gauss = {
  id: '5f0c8f6e-6f0a-4c59-9a43-0d7c1b7f3a11',
  email: 'gauss@axya.org',
  username: 'gauss',
  full_name: 'Carl Friedrich Gauss',
};

describe('App-wide protections (e2e, no database, no mail)', () => {
  let app: INestApplication<App>;
  let prisma: Mocks;
  let jwt: JwtService;
  const mail = { send: jest.fn().mockResolvedValue(true) };

  beforeAll(async () => {
    prisma = fakePrisma();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue(prisma)
      .overrideProvider(EmailService)
      .useValue(mail)
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
    jwt = app.get(JwtService);
  });

  afterAll(async () => {
    await app.close();
  });

  const token = (typ?: 'access' | 'refresh') =>
    jwt.sign(
      {
        sub: gauss.id,
        email: gauss.email,
        username: gauss.username,
        ...(typ ? { typ } : {}),
      },
      { expiresIn: 60 },
    );

  describe('health probes', () => {
    it('answers /health without a session and says nothing about configuration', async () => {
      const response = await request(app.getHttpServer()).get('/health');
      expect(response.status).toBe(200);
      expect(response.body).toEqual({ status: 'ok' });
    });

    it('answers /ready only while the database answers', async () => {
      await request(app.getHttpServer()).get('/ready').expect(200);
      prisma.$queryRaw.mockRejectedValueOnce(new Error('connection refused'));
      const down = await request(app.getHttpServer()).get('/ready');
      expect(down.status).toBe(503);
      expect(JSON.stringify(down.body)).not.toContain('connection refused');
    });
  });

  describe('headers, errors, and metrics', () => {
    it('sends the security headers on every answer, including a refusal', async () => {
      for (const path of ['/health', '/chats']) {
        const response = await request(app.getHttpServer()).get(path);
        expect(response.headers['x-content-type-options']).toBe('nosniff');
        expect(response.headers['x-frame-options']).toBe('DENY');
        expect(response.headers['content-security-policy']).toContain(
          "default-src 'none'",
        );
        expect(response.headers['strict-transport-security']).toContain(
          'max-age=',
        );
        expect(response.headers['x-powered-by']).toBeUndefined();
      }
    });

    it('answers a route that does not exist with a plain 404', async () => {
      const response = await request(app.getHttpServer())
        .get('/no-such-route')
        .set('Authorization', `Bearer ${token('access')}`);
      expect(response.status).toBe(404);
    });

    it('reports requests under route patterns, never under the address asked for', async () => {
      prisma.user.findUnique.mockResolvedValue(gauss);
      await request(app.getHttpServer())
        .get('/chats/5f0c8f6e-6f0a-4c59-9a43-0d7c1b7f3a99')
        .set('Authorization', `Bearer ${token('access')}`);
      const response = await request(app.getHttpServer()).get('/metrics');
      expect(response.status).toBe(200);
      expect(response.text).toContain('route="/health"');
      expect(response.text).toContain('route="/chats/:id"');
      expect(response.text).not.toContain('5f0c8f6e');
      expect(response.text).toContain('axya_api_uptime_seconds');
    });
  });

  describe('the global sign-in guard', () => {
    it.each([
      ['get', '/chats'],
      ['get', '/messages'],
      ['get', '/projects'],
      ['get', '/users/me'],
      ['get', '/users/me/sessions'],
      ['get', '/billing/me'],
      ['get', '/usage/me'],
      ['get', '/auth/profile'],
      ['post', '/auth/logout'],
      ['post', '/ai/chat'],
      ['post', '/compile'],
      ['post', '/storage/presigned-url'],
      ['post', '/pdfs'],
      ['post', '/panels'],
      ['post', '/chat-participants/invite'],
      ['post', '/project-members/invite'],
      ['post', '/arxiv/fetch'],
      ['post', '/doi/fetch'],
    ] as const)('%s %s needs a session', async (method, path) => {
      const response = await request(app.getHttpServer())[method](path);
      expect(response.status).toBe(401);
    });

    it('lets an access token in', async () => {
      prisma.user.findUnique.mockResolvedValue(gauss);
      const response = await request(app.getHttpServer())
        .get('/auth/profile')
        .set('Authorization', `Bearer ${token('access')}`);
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ user: { email: gauss.email } });
    });

    it('refuses a refresh token, and a token with no type, used to sign a request', async () => {
      prisma.user.findUnique.mockResolvedValue(gauss);
      for (const bearer of [token('refresh'), token()]) {
        await request(app.getHttpServer())
          .get('/auth/profile')
          .set('Authorization', `Bearer ${bearer}`)
          .expect(401);
      }
    });

    it('refuses a token signed with another secret', async () => {
      const forged = new JwtService({ secret: 'not-the-server-secret' }).sign({
        sub: gauss.id,
        typ: 'access',
      });
      await request(app.getHttpServer())
        .get('/auth/profile')
        .set('Authorization', `Bearer ${forged}`)
        .expect(401);
    });
  });

  describe('public routes', () => {
    it('reaches the Stripe webhook without a session, where it is refused for its missing signature', async () => {
      const response = await request(app.getHttpServer())
        .post('/billing/webhook')
        .send({});
      expect(response.status).toBe(400);
    });

    it('serves what every plan allows without a session', async () => {
      const response = await request(app.getHttpServer()).get(
        '/billing/limits',
      );
      expect(response.status).toBe(200);
      const body = response.body as { plans: unknown[] };
      expect(body.plans[0]).toMatchObject({
        plan: 'free',
        limits: { messages: 10, files_per_upload: 2 },
      });
    });
  });

  describe('validation and rate limits on sign-in', () => {
    it('refuses a malformed address before anything else runs', async () => {
      const response = await request(app.getHttpServer())
        .post('/auth/initiate-login')
        .send({ email: 'not-an-address' });
      expect(response.status).toBe(400);
      expect(prisma.user.findUnique).not.toHaveBeenCalledWith(
        expect.objectContaining({ where: { email: 'not-an-address' } }),
      );
    });

    it('allows five code requests a minute from one address and refuses the sixth, without sending mail', async () => {
      prisma.user.findUnique.mockResolvedValue(null);
      const statuses: number[] = [];
      // The malformed request above already used one of the five.
      for (let i = 0; i < 5; i++) {
        const response = await request(app.getHttpServer())
          .post('/auth/initiate-login')
          .send({ email: `nobody${i}@axya.org` });
        statuses.push(response.status);
      }
      expect(statuses.slice(0, 4).every((status) => status !== 429)).toBe(true);
      expect(statuses[4]).toBe(429);
      expect(mail.send).not.toHaveBeenCalled();
    });
  });

  describe('sessions and two-factor sign-in', () => {
    const withSession = (sid: string) =>
      jwt.sign(
        {
          sub: gauss.id,
          email: gauss.email,
          username: gauss.username,
          typ: 'access',
          sid,
        },
        { expiresIn: 60 },
      );

    it('accepts a token while its session is open and refuses it once the session is ended', async () => {
      prisma.user.findUnique.mockResolvedValue({
        ...gauss,
        sessions: [{ id: 'session-1', last_active: new Date() }],
      });
      await request(app.getHttpServer())
        .get('/auth/profile')
        .set('Authorization', `Bearer ${withSession('session-1')}`)
        .expect(200);

      prisma.user.findUnique.mockResolvedValue({ ...gauss, sessions: [] });
      const ended = await request(app.getHttpServer())
        .get('/auth/profile')
        .set('Authorization', `Bearer ${withSession('session-1')}`);
      expect(ended.status).toBe(401);
      expect(JSON.stringify(ended.body)).toContain('This session was ended');
      prisma.user.findUnique.mockResolvedValue(gauss);
    });

    it('reaches the two-factor step without a session, and refuses a made-up challenge', async () => {
      const response = await request(app.getHttpServer())
        .post('/auth/verify-two-factor')
        .send({ challenge_token: 'not-a-token', code: '123456' });
      expect(response.status).toBe(401);
      expect(JSON.stringify(response.body)).toContain('Start again');
    });

    it('refuses an access token offered as a two-factor challenge', async () => {
      const response = await request(app.getHttpServer())
        .post('/auth/verify-two-factor')
        .send({ challenge_token: token('access'), code: '123456' });
      expect(response.status).toBe(401);
    });

    it('refuses a code of the wrong shape in words', async () => {
      const response = await request(app.getHttpServer())
        .post('/auth/verify-two-factor')
        .send({ challenge_token: 'x', code: '12' });
      expect(response.status).toBe(400);
      expect(JSON.stringify(response.body)).toContain('authenticator app');
    });
  });

  describe("the operators' routes", () => {
    const root = {
      id: '9a1f3c2e-8b7d-4e6f-a5c4-3b2a1f0e9d8c',
      email: 'root@axya.org',
      username: 'root',
      full_name: 'Sofia Kovalevskaya',
    };
    const asRoot = () =>
      jwt.sign(
        {
          sub: root.id,
          email: root.email,
          username: root.username,
          typ: 'access',
        },
        { expiresIn: 60 },
      );
    const person = '5f0c8f6e-6f0a-4c59-9a43-0d7c1b7f3a12';
    const session = '5f0c8f6e-6f0a-4c59-9a43-0d7c1b7f3a13';
    const routes = [
      ['get', '/admin/me'],
      ['post', '/admin/confirm'],
      ['delete', '/admin/confirm'],
      ['get', '/admin/overview'],
      ['get', '/admin/health'],
      ['get', '/admin/people'],
      ['get', `/admin/people/${person}`],
      ['delete', `/admin/people/${person}/sessions/${session}`],
      ['delete', `/admin/people/${person}/sessions`],
      ['delete', `/admin/people/${person}/two-factor`],
      ['delete', `/admin/people/${person}`],
      ['get', '/admin/access'],
      ['put', '/admin/access'],
      ['get', '/admin/assistant'],
      ['get', '/admin/platform-ai'],
      ['put', '/admin/platform-ai'],
      ['get', '/admin/invitations'],
      ['get', '/admin/mail'],
      ['post', '/admin/mail/test'],
      ['get', '/admin/audit'],
      ['get', '/admin/system'],
    ] as const;
    let saved: string | undefined;

    beforeAll(() => {
      saved = process.env.ADMIN_EMAIL;
      process.env.ADMIN_EMAIL = root.email;
    });
    afterAll(() => {
      if (saved === undefined) delete process.env.ADMIN_EMAIL;
      else process.env.ADMIN_EMAIL = saved;
      prisma.user.findUnique.mockResolvedValue(gauss);
    });

    it.each(routes)('%s %s needs a session', async (method, path) => {
      const response = await request(app.getHttpServer())[method](path);
      expect(response.status).toBe(401);
    });

    it.each(routes)(
      '%s %s refuses a signed-in person who is not the administrator, and changes nothing',
      async (method, path) => {
        prisma.user.findUnique.mockResolvedValue(gauss);
        mail.send.mockClear();
        prisma.userSession.deleteMany.mockClear();
        prisma.user.delete.mockClear();
        prisma.platformSetting.upsert.mockClear();
        const response = await request(app.getHttpServer())
          [method](path)
          .set('Authorization', `Bearer ${token('access')}`)
          .send({
            code: '123456',
            confirm: gauss.email,
            mode: 'open',
            enabled: true,
          });
        expect(response.status).toBe(403);
        expect(JSON.stringify(response.body)).toContain(
          'Only the administrator can do that.',
        );
        expect(mail.send).not.toHaveBeenCalled();
        expect(prisma.userSession.deleteMany).not.toHaveBeenCalled();
        expect(prisma.user.delete).not.toHaveBeenCalled();
        expect(prisma.platformSetting.upsert).not.toHaveBeenCalled();
      },
    );

    it('writes each refused attempt to the audit log', async () => {
      prisma.user.findUnique.mockResolvedValue(gauss);
      prisma.auditLog.create.mockClear();
      await request(app.getHttpServer())
        .get('/admin/overview')
        .set('Authorization', `Bearer ${token('access')}`)
        .expect(403);
      const written = prisma.auditLog.create.mock.calls.map(
        (call: unknown[]) =>
          (call[0] as { data: Record<string, unknown> }).data,
      );
      expect(written).toContainEqual(
        expect.objectContaining({
          user_id: gauss.id,
          action: 'admin.access_refused',
          status: 'refused',
        }),
      );
    });

    it('lets the administrator in, but not from another site', async () => {
      prisma.user.findUnique.mockResolvedValue(root);
      const me = await request(app.getHttpServer())
        .get('/admin/me')
        .set('Authorization', `Bearer ${asRoot()}`);
      expect(me.status).toBe(200);
      expect(me.body).toMatchObject({
        email: root.email,
        two_factor_enabled: false,
        confirmed_until: null,
      });
      await request(app.getHttpServer())
        .get('/admin/me')
        .set('Authorization', `Bearer ${asRoot()}`)
        .set('Origin', 'https://evil.example')
        .expect(403);
    });

    it('refuses sensitive changes without a fresh confirmation, and says how to give one', async () => {
      prisma.user.findUnique.mockResolvedValue(root);
      prisma.userSecurity.findUnique.mockResolvedValue(null);
      for (const [method, path] of [
        ['delete', `/admin/people/${person}`],
        ['delete', `/admin/people/${person}/two-factor`],
        ['put', '/admin/access'],
        ['put', '/admin/platform-ai'],
      ] as const) {
        const response = await request(app.getHttpServer())
          [method](path)
          .set('Authorization', `Bearer ${asRoot()}`)
          .send({ confirm: 'someone@axya.org', mode: 'open', enabled: true });
        expect(response.status).toBe(403);
        expect(response.body).toMatchObject({ code: 'two_factor_required' });
      }
      expect(prisma.user.delete).not.toHaveBeenCalled();
      expect(prisma.platformSetting.upsert).not.toHaveBeenCalled();
    });

    it("sends the test message to the administrator's own address and nowhere else", async () => {
      prisma.user.findUnique.mockResolvedValue(root);
      mail.send.mockClear();
      const response = await request(app.getHttpServer())
        .post('/admin/mail/test')
        .set('Authorization', `Bearer ${asRoot()}`)
        .send({ to: 'someone-else@example.org' });
      expect(response.status).toBe(200);
      expect(mail.send).toHaveBeenCalledTimes(1);
      expect(mail.send).toHaveBeenCalledWith(
        expect.objectContaining({ to: root.email }),
      );
    });
  });

  describe('the contact form', () => {
    const message = {
      topic: 'question',
      name: 'Emmy Noether',
      email: 'noether@example.org',
      message: 'Does Axya read scanned papers from the 1920s?',
    };

    it('takes a message without a session and hands it to the mail service with the writer as Reply-To', async () => {
      mail.send.mockClear();
      const response = await request(app.getHttpServer())
        .post('/contact')
        .send(message);
      expect(response.status).toBe(200);
      expect(response.body).toEqual({ sent: true });
      expect(mail.send).toHaveBeenCalledTimes(1);
      expect(mail.send).toHaveBeenCalledWith(
        expect.objectContaining({ replyTo: 'noether@example.org' }),
      );
    });

    it('refuses a message with a broken address in words, and sends nothing', async () => {
      mail.send.mockClear();
      const response = await request(app.getHttpServer())
        .post('/contact')
        .send({ ...message, email: 'noether', message: 'short' });
      expect(response.status).toBe(400);
      expect(JSON.stringify(response.body)).toContain(
        'That address is missing something',
      );
      expect(JSON.stringify(response.body)).toContain('Write a little more');
      expect(mail.send).not.toHaveBeenCalled();
    });

    it('refuses the fourth message in a minute from one address', async () => {
      // The two requests above used two of the three.
      await request(app.getHttpServer()).post('/contact').send(message);
      const response = await request(app.getHttpServer())
        .post('/contact')
        .send(message);
      expect(response.status).toBe(429);
    });
  });
});
