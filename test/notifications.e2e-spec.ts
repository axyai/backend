import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { EmailService } from '../src/common/email/email.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { signUnsubscribe } from '../src/notifications/unsubscribe-token';

/**
 * Boots the whole app with a fake database and a fake mail service, and checks the notification routes and the panel's new account rules as every request meets them: the sign-in guard, a person's own rows only, the public unsubscribe pair and its signed links, a suspended account refused on every request, and administrators granted by the root. Nothing here connects to a database, sends mail, or pushes.
 */

type Mocks = Record<string, Record<string, jest.Mock>> & {
  $queryRaw: jest.Mock;
};

/** The first argument of a mock's call (the last with -1), typed for reading. */
const argOf = (mock: jest.Mock, call = 0) =>
  (mock.mock.calls.at(call) as [Record<string, Record<string, unknown>>])[0];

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
      )
        return undefined;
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
const ROW = '7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';

describe('Notifications and account rules (e2e, no database, no mail)', () => {
  let app: INestApplication<App>;
  let prisma: Mocks;
  let jwt: JwtService;
  const mail = { send: jest.fn().mockResolvedValue(true) };
  let secret = '';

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
    secret = process.env.JWT_SECRET ?? '';
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    prisma.user.findUnique.mockReset().mockResolvedValue(gauss);
  });

  const token = () =>
    jwt.sign(
      {
        sub: gauss.id,
        email: gauss.email,
        username: gauss.username,
        typ: 'access',
      },
      { expiresIn: 60 },
    );
  const as = (
    method: 'get' | 'post' | 'patch' | 'put' | 'delete',
    path: string,
  ) =>
    request(app.getHttpServer())
      [method](path)
      .set('Authorization', `Bearer ${token()}`);

  it.each([
    ['get', '/notifications'],
    ['get', '/notifications/unread'],
    ['get', '/notifications/stream'],
    ['get', '/notifications/settings'],
    ['patch', '/notifications/settings'],
    ['post', '/notifications/read-all'],
    ['patch', `/notifications/${ROW}`],
    ['delete', `/notifications/${ROW}`],
    ['put', `/notifications/mutes/chat/${ROW}`],
    ['post', '/notifications/push/subscriptions'],
  ] as const)('%s %s needs a session', async (method, path) => {
    const response = await request(app.getHttpServer())[method](path);
    expect(response.status).toBe(401);
  });

  it('lists only the signed-in person’s own rows', async () => {
    prisma.notification.findMany.mockResolvedValue([]);
    prisma.notification.count.mockResolvedValue(0);
    const response = await as('get', '/notifications?limit=5');
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      items: [],
      unread: 0,
      offset: 0,
      next_offset: null,
    });
    expect(argOf(prisma.notification.findMany).where.user_id).toBe(gauss.id);
  });

  it('answers 404 for a row that is not the person’s, to read or to dismiss', async () => {
    prisma.notification.findFirst.mockResolvedValue(null);
    prisma.notification.updateMany.mockResolvedValue({ count: 0 });
    expect(
      (await as('patch', `/notifications/${ROW}`).send({ read: true })).status,
    ).toBe(404);
    expect((await as('delete', `/notifications/${ROW}`)).status).toBe(404);
    const where = argOf(prisma.notification.updateMany, -1).where;
    expect(where).toMatchObject({ id: ROW, user_id: gauss.id });
  });

  it('refuses to mute a chat the person cannot see', async () => {
    prisma.chat.findUnique.mockResolvedValue(null);
    expect((await as('put', `/notifications/mutes/chat/${ROW}`)).status).toBe(
      404,
    );
  });

  it('checks the settings body', async () => {
    const bad = await as('patch', '/notifications/settings').send({
      digest: 'weekly',
    });
    expect(bad.status).toBe(400);
    const locked = await as('patch', '/notifications/settings').send({
      channels: { security: { email: false } },
    });
    expect(locked.status).toBe(400);
    expect((locked.body as { message: string }).message).toBe(
      'Security notices cannot be turned off.',
    );
  });

  it('answers the public unsubscribe pair only for a signed, unexpired link', async () => {
    expect(
      (
        await request(app.getHttpServer()).get(
          '/notifications/unsubscribe?token=forged.link',
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await request(app.getHttpServer())
          .post('/notifications/unsubscribe')
          .send({ token: 'forged.link' })
      ).status,
    ).toBe(400);
    const old = signUnsubscribe(
      secret,
      gauss.id,
      'messages',
      Date.now() - 100 * 86_400_000,
    );
    expect(
      (
        await request(app.getHttpServer())
          .post('/notifications/unsubscribe')
          .send({ token: old })
      ).status,
    ).toBe(410);
    const good = signUnsubscribe(secret, gauss.id, 'messages');
    const described = await request(app.getHttpServer()).get(
      `/notifications/unsubscribe?token=${encodeURIComponent(good)}`,
    );
    expect(described.status).toBe(200);
    expect(described.body).toEqual({ category: 'messages', label: 'Messages' });
    prisma.notificationUnsubscribe.create.mockResolvedValue({});
    prisma.notificationSetting.findUnique.mockResolvedValue(null);
    prisma.notificationSetting.upsert.mockResolvedValue({});
    prisma.notification.updateMany.mockResolvedValue({ count: 0 });
    const pressed = await request(app.getHttpServer()).post(
      `/notifications/unsubscribe?token=${encodeURIComponent(good)}`,
    );
    expect(pressed.status).toBe(200);
    expect(pressed.body).toMatchObject({
      category: 'messages',
      unsubscribed: true,
    });
    expect(argOf(prisma.notificationSetting.upsert).create).toMatchObject({
      user_id: gauss.id,
      channels: { messages: { email: false } },
    });
    expect(mail.send).not.toHaveBeenCalled();
  });

  it('refuses every request from a suspended account, saying where to write', async () => {
    prisma.user.findUnique.mockResolvedValue({
      ...gauss,
      suspended_at: new Date(),
    });
    const response = await as('get', '/notifications');
    expect(response.status).toBe(401);
    expect(response.body).toMatchObject({ code: 'account_suspended' });
    expect((response.body as { message: string }).message).toMatch(/contact@/);
  });

  it('lets a granted administrator into the panel with its role, and keeps root-only changes for the root', async () => {
    prisma.user.findUnique.mockImplementation(
      ({ select }: { select?: Record<string, unknown> }) =>
        Promise.resolve(
          select && 'admin_granted_at' in select && !('email' in select)
            ? { admin_granted_at: new Date(), suspended_at: null }
            : gauss,
        ),
    );
    prisma.userSecurity.findUnique.mockResolvedValue({
      two_factor_enabled: false,
      two_factor_secret: null,
    });
    const me = await as('get', '/admin/me');
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ role: 'admin', email: gauss.email });
    const grant = await as('post', '/admin/admins').send({
      email: 'riemann@axya.org',
    });
    expect(grant.status).toBe(403);
  });

  it('keeps everyone else out of the panel', async () => {
    prisma.user.findUnique.mockImplementation(
      ({ select }: { select?: Record<string, unknown> }) =>
        Promise.resolve(
          select && 'admin_granted_at' in select && !('email' in select)
            ? { admin_granted_at: null, suspended_at: null }
            : gauss,
        ),
    );
    expect((await as('get', '/admin/me')).status).toBe(403);
    expect((await as('get', '/admin/admins')).status).toBe(403);
  });
});
