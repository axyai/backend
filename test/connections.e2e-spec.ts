import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { EmailService } from '../src/common/email/email.service';
import { StorageService } from '../src/modules/storage/storage.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { ConnectionsService } from '../src/connections/connections.service';
import { LinkedSourcesService } from '../src/connections/linked-sources.service';
import { MemoryConnectionsStore } from '../src/connections/memory-store.testing-spec';
import {
  TEST_CODE,
  TEST_REPOSITORY,
} from '../src/connections/providers/test-source';

/**
 * Connections through the whole app (the sign-in guard, the body checks, the plan, and the real access checks on the chat and the project), with a fake database for everything but the connections' own rows, which are kept in memory, and the test source for a provider, so nothing here leaves the process.
 */

type Mocks = Record<string, Record<string, jest.Mock>> & {
  $queryRaw: jest.Mock;
};

/** Every model method is a jest.fn resolving to null, as in recordings.e2e-spec.ts. */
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

const person = (id: string, name: string, tier: string) => ({
  id,
  email: `${name}@axya.org`,
  username: name,
  full_name: name,
  subscription_tier: tier,
  subscription_status: 'active',
});
const people = {
  noether: person('0b6f2c1e-8d1b-4a53-9a43-0d7c1b7f3a01', 'noether', 'max'),
  gauss: person('5f0c8f6e-6f0a-4c59-9a43-0d7c1b7f3a11', 'gauss', 'free'),
  kovalevskaya: person(
    '6a0c8f6e-6f0a-4c59-9a43-0d7c1b7f3a31',
    'kovalevskaya',
    'max',
  ),
  riemann: person('7a1d3e5c-2b4f-4d68-8a43-0d7c1b7f3a21', 'riemann', 'max'),
};

const CHAT = '9c2e4f6a-1b3d-4e5f-8a7b-0c1d2e3f4a5b';
const TRASHED = '1c2e4f6a-1b3d-4e5f-8a7b-0c1d2e3f4a5c';
const PROJECT = '2d2e4f6a-1b3d-4e5f-8a7b-0c1d2e3f4a5d';

describe('Connections (e2e, no database, no provider)', () => {
  let app: INestApplication<App>;
  let prisma: Mocks;
  let jwt: JwtService;
  let store: MemoryConnectionsStore;
  let sources: LinkedSourcesService;

  beforeAll(async () => {
    prisma = fakePrisma();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue(prisma)
      .overrideProvider(EmailService)
      .useValue({ send: jest.fn().mockResolvedValue(true) })
      .overrideProvider(StorageService)
      .useValue({
        configured: false,
        getEnv: () => 'test',
        keyOfUrl: () => null,
      })
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
    jwt = app.get(JwtService);
    store = new MemoryConnectionsStore();
    app.get(ConnectionsService).store = store;
    sources = app.get(LinkedSourcesService);
    sources.store = store;
  });

  afterAll(async () => {
    await app.close();
  });

  /** The chat and the project are noether's; kovalevskaya is a viewer of the project the chat is in; riemann has nothing to do with either; the other chat is in the trash. */
  beforeEach(() => {
    prisma.planOverride.findUnique.mockResolvedValue(null);
    prisma.chat.findUnique.mockImplementation(
      (args: {
        where: { id: string };
        select?: {
          project?: { select?: { members?: { where: { user_id: string } } } };
        };
      }) => {
        const asker = args.select?.project?.select?.members?.where.user_id;
        const row = {
          created_by: people.noether.id,
          project_id: PROJECT,
          participants: [],
          project: {
            created_by: people.noether.id,
            deleted_at: null,
            members:
              asker === people.kovalevskaya.id ? [{ role: 'viewer' }] : [],
          },
        };
        return Promise.resolve(
          args.where.id === CHAT
            ? { ...row, id: CHAT, deleted_at: null }
            : args.where.id === TRASHED
              ? { ...row, id: TRASHED, deleted_at: new Date() }
              : null,
        );
      },
    );
    prisma.project.findUnique.mockImplementation(
      (args: {
        where: { id: string };
        select?: { members?: { where: { user_id: string } } };
      }) =>
        Promise.resolve(
          args.where.id === PROJECT
            ? {
                id: PROJECT,
                created_by: people.noether.id,
                deleted_at: null,
                members:
                  args.select?.members?.where.user_id === people.kovalevskaya.id
                    ? [{ role: 'viewer' }]
                    : [],
              }
            : null,
        ),
    );
  });

  const as = (who: keyof typeof people) => {
    const signedIn = people[who];
    prisma.user.findUnique.mockResolvedValue(signedIn);
    return `Bearer ${jwt.sign({ sub: signedIn.id, email: signedIn.email, username: signedIn.username, typ: 'access' }, { expiresIn: 60 })}`;
  };
  const http = () => request(app.getHttpServer());
  const connect = async (who: keyof typeof people) => {
    const started = await http()
      .post('/connections/test/start')
      .set('Authorization', as(who))
      .send({ return_to: '/settings/connections' })
      .expect(200);
    const state = new URL(
      (started.body as { authorize_url: string }).authorize_url,
    ).searchParams.get('state')!;
    const finished = await http()
      .post('/connections/test/finish')
      .set('Authorization', as(who))
      .send({ code: TEST_CODE, state });
    return { state, finished };
  };

  it('needs a signed-in person, a known provider, and a well-formed body', async () => {
    await http().get('/connections').expect(401);
    await http()
      .get('/sources?chat_id=' + CHAT)
      .expect(401);
    await http()
      .post('/connections/gitlab/start')
      .set('Authorization', as('noether'))
      .send({})
      .expect(404);
    await http()
      .post('/connections/test/finish')
      .set('Authorization', as('noether'))
      .send({ state: 'x' })
      .expect(400);
    await http()
      .post('/sources')
      .set('Authorization', as('noether'))
      .send({ chat_id: CHAT, provider: 'gitlab', kind: 'repository' })
      .expect(400);
    await http()
      .get('/sources')
      .set('Authorization', as('noether'))
      .expect(400);
  });

  it('refuses a plan without connections with 402, and says so in the overview', async () => {
    const overview = await http()
      .get('/connections')
      .set('Authorization', as('gauss'))
      .expect(200);
    expect(overview.body).toMatchObject({ entitled: false, plan: 'free' });
    const refused = await http()
      .post('/connections/test/start')
      .set('Authorization', as('gauss'))
      .send({})
      .expect(402);
    expect(refused.body).toMatchObject({
      code: 'plan_limit',
      measure: 'connections',
      upgrade: true,
    });
  });

  it('connects through the round trip, once, and never sends a token back', async () => {
    const { state, finished } = await connect('noether');
    expect(finished.status).toBe(200);
    expect(finished.body).toMatchObject({
      provider: 'test',
      name: 'Test source',
      account: 'euler (test)',
      return_to: '/settings/connections',
      source: null,
    });
    await http()
      .post('/connections/test/finish')
      .set('Authorization', as('noether'))
      .send({ code: TEST_CODE, state })
      .expect(400);
    const overview = await http()
      .get('/connections')
      .set('Authorization', as('noether'))
      .expect(200);
    const body = overview.body as {
      entitled: boolean;
      providers: Array<{ id: string; configured: boolean; connected: unknown }>;
    };
    expect(body.entitled).toBe(true);
    expect(body.providers.map((p) => [p.id, p.configured])).toEqual([
      ['github', false],
      ['drive', false],
      ['dropbox', false],
      ['onedrive', false],
      ['zotero', false],
      ['test', true],
    ]);
    expect(body.providers[5].connected).toMatchObject({ status: 'active' });
    expect(JSON.stringify([finished.body, overview.body])).not.toMatch(
      /test-access|test-refresh|sealed|v1\./,
    );
    // Another person's finish with this person's state is refused, and the state is spent.
    const started = await http()
      .post('/connections/test/start')
      .set('Authorization', as('noether'))
      .send({})
      .expect(200);
    const stolen = new URL(
      (started.body as { authorize_url: string }).authorize_url,
    ).searchParams.get('state')!;
    await http()
      .post('/connections/test/finish')
      .set('Authorization', as('riemann'))
      .send({ code: TEST_CODE, state: stolen })
      .expect(400);
  });

  it('links a repository to a chat for who may write there, and shows it only to who may read', async () => {
    const added = await http()
      .post('/sources')
      .set('Authorization', as('noether'))
      .send({
        chat_id: CHAT,
        provider: 'test',
        kind: 'repository',
        repository: TEST_REPOSITORY,
        branch: 'main',
        paths: '*.tex',
      })
      .expect(201);
    const id = (added.body as { id: string }).id;
    await sources.settled(id);
    const listed = await http()
      .get(`/sources?chat_id=${CHAT}`)
      .set('Authorization', as('noether'))
      .expect(200);
    expect(listed.body).toMatchObject({
      can_edit: true,
      sources: [{ id, status: 'ready', files: 3, title: TEST_REPOSITORY }],
    });
    const files = await http()
      .get(`/sources/${id}/files`)
      .set('Authorization', as('noether'))
      .expect(200);
    const fileId = (files.body as { files: Array<{ id: string }> }).files[0].id;

    // A viewer of the project reads and cannot change.
    const viewed = await http()
      .get(`/sources?chat_id=${CHAT}`)
      .set('Authorization', as('kovalevskaya'))
      .expect(200);
    expect((viewed.body as { can_edit: boolean }).can_edit).toBe(false);
    const file = await http()
      .get(`/sources/files/${fileId}`)
      .set('Authorization', as('kovalevskaya'))
      .expect(200);
    expect((file.body as { text: string }).text).toContain('\\documentclass');
    await http()
      .post(`/sources/${id}/refresh`)
      .set('Authorization', as('kovalevskaya'))
      .expect(403);
    await http()
      .delete(`/sources/${id}`)
      .set('Authorization', as('kovalevskaya'))
      .expect(403);

    // An outsider gets 404 everywhere, on a plan that includes connections.
    for (const path of [
      `/sources?chat_id=${CHAT}`,
      `/sources/${id}/files`,
      `/sources/files/${fileId}`,
    ])
      await http().get(path).set('Authorization', as('riemann')).expect(404);
    await http()
      .post(`/sources/${id}/refresh`)
      .set('Authorization', as('riemann'))
      .expect(404);

    // A chat in the trash has no sources, and takes none.
    await http()
      .get(`/sources?chat_id=${TRASHED}`)
      .set('Authorization', as('noether'))
      .expect(404);
    await http()
      .post('/sources')
      .set('Authorization', as('noether'))
      .send({
        chat_id: TRASHED,
        provider: 'test',
        kind: 'repository',
        repository: TEST_REPOSITORY,
        branch: 'main',
      })
      .expect(404);

    // A project's link is for its members: the viewer reads it, the outsider does not.
    const project = await http()
      .post('/sources')
      .set('Authorization', as('noether'))
      .send({
        project_id: PROJECT,
        provider: 'test',
        kind: 'files',
        files: [{ id: 'file:exercises.tex', name: 'exercises.tex' }],
      })
      .expect(201);
    await sources.settled((project.body as { id: string }).id);
    await http()
      .get(`/sources?project_id=${PROJECT}`)
      .set('Authorization', as('kovalevskaya'))
      .expect(200);
    await http()
      .get(`/sources?project_id=${PROJECT}`)
      .set('Authorization', as('riemann'))
      .expect(404);

    await http()
      .delete(`/sources/${id}`)
      .set('Authorization', as('noether'))
      .expect(204);
  });

  it('disconnects, keeping what was read as copies', async () => {
    const answer = await http()
      .delete('/connections/test')
      .set('Authorization', as('noether'))
      .expect(200);
    expect(answer.body).toEqual({ revoked: true, kept: 1 });
    await http()
      .delete('/connections/test')
      .set('Authorization', as('noether'))
      .expect(404);
    await http()
      .get('/connections/test/places?kind=repository')
      .set('Authorization', as('noether'))
      .expect(409);
  });

  it('has no test source in production', async () => {
    const service = app.get(ConnectionsService);
    const before = service.env;
    service.env = { ...before, NODE_ENV: 'production' };
    try {
      const overview = await http()
        .get('/connections')
        .set('Authorization', as('noether'))
        .expect(200);
      expect(
        (overview.body as { providers: Array<{ id: string }> }).providers.map(
          (p) => p.id,
        ),
      ).toEqual(['github', 'drive', 'dropbox', 'onedrive', 'zotero']);
      await http()
        .post('/connections/test/start')
        .set('Authorization', as('noether'))
        .send({})
        .expect(404);
    } finally {
      service.env = before;
    }
  });
});
