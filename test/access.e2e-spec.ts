import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { AccessPolicyService } from '../src/auth/access-policy.service';
import { EmailService } from '../src/common/email/email.service';
import { PrismaService } from '../src/prisma/prisma.service';

/**
 * The sign-up and sign-in routes obey who may sign up, as the administrator set it in the panel (the `sign_up_access` platform setting), with the launch list as the default and the administrator's own address always let through. The whole app boots with a fake database and a fake mail service: nothing connects and nothing is sent.
 */

type Model = Record<string, jest.Mock>;

function fakePrisma() {
  const models: Record<string, Model> = {};
  const target: Record<string, unknown> = {
    $queryRaw: jest.fn().mockResolvedValue([{ ok: 1 }]),
  };
  return new Proxy(target, {
    get: (store, name) => {
      if (typeof name === 'symbol') return undefined;
      if (name in store) return store[name];
      if (
        name === 'then' ||
        name.startsWith('onModule') ||
        name.startsWith('$')
      )
        return undefined;
      return (models[name] ??= new Proxy<Model>(
        {},
        {
          get: (methods, method) =>
            typeof method === 'symbol'
              ? undefined
              : (methods[method] ??= jest.fn().mockResolvedValue(null)),
        },
      ));
    },
  }) as unknown as Record<string, Model>;
}

describe('who may sign up and sign in (e2e, no database, no mail)', () => {
  let app: INestApplication<App>;
  let prisma: Record<string, Model>;
  let policy: AccessPolicyService;
  let clock = Date.now();
  const mail = { send: jest.fn().mockResolvedValue(true) };
  let saved: string | undefined;

  /** Stores a policy as the panel would and moves the clock past the ten-second cache. */
  const store = (value: unknown) => {
    prisma.platformSetting.findUnique.mockResolvedValue(
      value === null
        ? null
        : {
            key: 'sign_up_access',
            value,
            updated_at: new Date(),
            updated_by: null,
          },
    );
    clock += 11_000;
  };

  beforeAll(async () => {
    saved = process.env.ADMIN_EMAIL;
    process.env.ADMIN_EMAIL = 'root@example.net';
    prisma = fakePrisma();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue(prisma)
      .overrideProvider(EmailService)
      .useValue(mail)
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
    policy = app.get(AccessPolicyService);
    policy.now = () => clock;
  });

  afterAll(async () => {
    if (saved === undefined) delete process.env.ADMIN_EMAIL;
    else process.env.ADMIN_EMAIL = saved;
    await app.close();
  });

  beforeEach(() => mail.send.mockClear());

  it('refuses an address outside the launch list while nothing is stored, before any code is sent', async () => {
    store(null);
    const response = await request(app.getHttpServer())
      .post('/auth/initiate-login')
      .send({ email: 'noether@example.org' });
    expect(response.status).toBe(400);
    expect(JSON.stringify(response.body)).toContain(
      'restricted to @axya.org, @axeom.org',
    );
    expect(mail.send).not.toHaveBeenCalled();
  });

  it('follows a stored list for sign-up as well as sign-in', async () => {
    store({ mode: 'restricted', domains: ['ias.edu'] });
    const outside = await request(app.getHttpServer())
      .post('/auth/initiate-registration')
      .send({
        email: 'gauss@axya.org',
        username: 'gauss',
        full_name: 'Carl Friedrich Gauss',
      });
    expect(outside.status).toBe(400);
    expect(JSON.stringify(outside.body)).toContain('@ias.edu');
    const inside = await request(app.getHttpServer())
      .post('/auth/initiate-registration')
      .send({
        email: 'noether@ias.edu',
        username: 'noether',
        full_name: 'Emmy Noether',
      });
    expect(inside.status).toBeLessThan(300);
    expect(mail.send).toHaveBeenCalledTimes(1);
  });

  it('lets any address through when open to everyone', async () => {
    store({ mode: 'open', domains: [] });
    const response = await request(app.getHttpServer())
      .post('/auth/initiate-login')
      .send({ email: 'riemann@example.org' });
    // Past the domain check, the address has no account in the fake database.
    expect(response.status).toBe(401);
    expect(JSON.stringify(response.body)).toContain('No account found');
  });

  it("always lets the administrator's own address through", async () => {
    store({ mode: 'restricted', domains: ['ias.edu'] });
    const response = await request(app.getHttpServer())
      .post('/auth/initiate-login')
      .send({ email: 'root@example.net' });
    expect(response.status).toBe(401);
    expect(JSON.stringify(response.body)).toContain('No account found');
  });
});
