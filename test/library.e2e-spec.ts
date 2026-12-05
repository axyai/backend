import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { EmailService } from '../src/common/email/email.service';
import { PrismaService } from '../src/prisma/prisma.service';

/**
 * The library through the whole app, with a fake database and a fake mail service: every route needs a session, another person's paper, folder, and tag answer 404 as if they did not exist, a project's viewer reads its library but may not change it, and bad input is refused in words. Nothing connects to a database or sends mail.
 */

type Model = Record<string, jest.Mock>;
type Mocks = Record<string, Model>;

function fakePrisma(): Mocks {
  const target: Record<string, unknown> = {
    $queryRaw: jest.fn().mockResolvedValue([{ ok: 1 }]),
    $transaction: jest.fn((work: unknown) =>
      typeof work === 'function'
        ? (work as (tx: unknown) => unknown)(proxy)
        : Promise.all(work as Promise<unknown>[]),
    ),
  };
  const proxy = new Proxy(target as Mocks, {
    get: (store, name) => {
      if (typeof name === 'symbol') return undefined;
      if (name in store) return store[name];
      if (
        name === 'then' ||
        name.startsWith('onModule') ||
        name.startsWith('$')
      )
        return undefined;
      return (store[name] = new Proxy<Model>(
        {},
        {
          get: (methods, method) =>
            typeof method === 'symbol'
              ? undefined
              : (methods[method] ??= jest.fn().mockResolvedValue(null)),
        },
      ));
    },
  });
  return proxy;
}

const kovalevskaya = {
  id: '6a1d2c3b-4e5f-4a6b-8c7d-9e0f1a2b3c4d',
  email: 'kovalevskaya@axya.org',
  username: 'kovalevskaya',
  full_name: 'Sofia Kovalevskaya',
};
/** The refusal's sentence (or sentences) as the server sent it. */
const messageOf = (answer: { body: unknown }) =>
  (answer.body as { message?: string | string[] }).message;

const NOETHER = '0b7c4f2e-1d3a-4c5b-9e8f-7a6b5c4d3e2f';
const PROJECT = '3c2b1a09-8f7e-4d6c-9b5a-4e3d2c1b0a99';
const ITEM = '11111111-2222-4333-8444-555555555555';
const FOLDER = '22222222-3333-4444-8555-666666666666';
const TAG = '33333333-4444-4555-8666-777777777777';
const NOETHERS_LIBRARY = {
  id: 'lib-noether',
  user_id: NOETHER,
  project_id: null,
};

describe('the library (e2e, no database, no mail)', () => {
  let app: INestApplication<App>;
  let prisma: Mocks;
  let jwt: JwtService;

  beforeAll(async () => {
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
    await app.close();
  });

  beforeEach(() => {
    prisma.user.findUnique.mockResolvedValue(kovalevskaya);
  });

  const bearer = () =>
    `Bearer ${jwt.sign({ sub: kovalevskaya.id, email: kovalevskaya.email, username: kovalevskaya.username, typ: 'access' }, { expiresIn: 60 })}`;
  const as = (method: 'get' | 'post' | 'patch' | 'delete', path: string) =>
    request(app.getHttpServer())[method](path).set('Authorization', bearer());

  it.each([
    ['get', '/library'],
    ['get', '/library/items'],
    ['get', `/library/items/${ITEM}`],
    ['post', '/library/items'],
    ['post', '/library/saved'],
    ['patch', `/library/folders/${FOLDER}`],
    ['delete', `/library/tags/${TAG}`],
    ['post', '/library/import'],
    ['post', '/library/export'],
  ] as const)('%s %s needs a session', async (method, path) => {
    await request(app.getHttpServer())[method](path).expect(401);
  });

  it("answers 404 for another person's paper, folder, and tag, read or changed, in words", async () => {
    prisma.libraryItem.findUnique.mockResolvedValue({
      id: ITEM,
      library: NOETHERS_LIBRARY,
    });
    prisma.libraryFolder.findUnique.mockResolvedValue({
      id: FOLDER,
      library: NOETHERS_LIBRARY,
    });
    prisma.libraryTag.findUnique.mockResolvedValue({
      id: TAG,
      library: NOETHERS_LIBRARY,
    });
    const answers = [
      await as('get', `/library/items/${ITEM}`),
      await as('patch', `/library/items/${ITEM}`).send({ starred: true }),
      await as('delete', `/library/items/${ITEM}`),
      await as('patch', `/library/folders/${FOLDER}`).send({
        name: 'Mine now',
      }),
      await as('delete', `/library/folders/${FOLDER}`),
      await as('patch', `/library/tags/${TAG}`).send({ name: 'Mine now' }),
      await as('delete', `/library/tags/${TAG}`),
    ];
    expect(answers.map((answer) => answer.status)).toEqual([
      404, 404, 404, 404, 404, 404, 404,
    ]);
    expect(messageOf(answers[0])).toBe(
      'That paper is not in your library, or you do not have access to it.',
    );
    expect(messageOf(answers[3])).toBe(
      'That folder does not exist, or you do not have access to it.',
    );
    expect(messageOf(answers[5])).toBe(
      'That tag does not exist, or you do not have access to it.',
    );
    expect(prisma.libraryItem.update).not.toHaveBeenCalled();
    expect(prisma.libraryFolder.update).not.toHaveBeenCalled();
    expect(prisma.libraryTag.update).not.toHaveBeenCalled();
    expect(prisma.libraryItem.deleteMany).not.toHaveBeenCalled();
  });

  it("lets a project's viewer read its library and refuses every change with 403 in words", async () => {
    prisma.project.findUnique.mockResolvedValue({
      id: PROJECT,
      created_by: NOETHER,
      deleted_at: null,
      members: [{ role: 'viewer' }],
    });
    prisma.library.findUnique.mockResolvedValue({ id: 'lib-project' });
    prisma.libraryItem.count.mockResolvedValue(0);
    prisma.libraryItem.findMany.mockResolvedValue([]);
    await as('get', `/library/items?project=${PROJECT}`).expect(200);
    const projectLibrary = {
      id: 'lib-project',
      user_id: null,
      project_id: PROJECT,
    };
    prisma.libraryItem.findUnique.mockResolvedValue({
      id: ITEM,
      library: projectLibrary,
    });
    prisma.libraryFolder.findUnique.mockResolvedValue({
      id: FOLDER,
      library: projectLibrary,
    });
    const refused = [
      await as('post', '/library/folders').send({
        name: 'Invariants',
        project: PROJECT,
      }),
      await as('post', '/library/tags').send({
        name: 'Hilbert',
        color: 'blue',
        project: PROJECT,
      }),
      await as('post', '/library/items').send({
        paper_id: 'doi:10.1007/bf01464225',
        project: PROJECT,
      }),
      await as('patch', `/library/items/${ITEM}`).send({ read_status: 'read' }),
      await as('patch', `/library/folders/${FOLDER}`).send({ name: 'Renamed' }),
      await as('post', '/library/import').send({
        text: '@article{noether1921, title={Idealtheorie in Ringbereichen}}',
        project: PROJECT,
      }),
    ];
    expect(refused.map((answer) => answer.status)).toEqual([
      403, 403, 403, 403, 403, 403,
    ]);
    for (const answer of refused)
      expect(typeof messageOf(answer)).toBe('string');
    expect(messageOf(refused[3])).toBe(
      "You can read this project's library but not change it. Ask its owner or an admin for editor access.",
    );
    expect(prisma.libraryFolder.create).not.toHaveBeenCalled();
    expect(prisma.libraryTag.create).not.toHaveBeenCalled();
    expect(prisma.libraryItem.create).not.toHaveBeenCalled();
  });

  it('refuses bad input in words before touching the library', async () => {
    prisma.libraryItem.findMany.mockClear();
    const sort = await as('get', '/library/items?sort=cited');
    expect(sort.status).toBe(400);
    expect(messageOf(sort)).toContain('Sort by added, year, title, or author.');
    const saved = await as('post', '/library/saved').send({ ids: [] });
    expect(saved.status).toBe(400);
    expect(messageOf(saved)).toContain('Give at least one paper id.');
    const tag = await as('post', '/library/tags').send({
      name: 'Classics',
      color: 'magenta',
    });
    expect(tag.status).toBe(400);
    expect(messageOf(tag)).toContain(
      'The color is one of grey, red, orange, amber, green, teal, blue, indigo, purple, pink.',
    );
    const folder = await as('post', '/library/folders').send({ name: '' });
    expect(folder.status).toBe(400);
    expect(messageOf(folder)).toContain('Give the folder a name.');
    const notAnId = await as('get', '/library/items/not-an-id');
    expect(notAnId.status).toBe(404);
    expect(messageOf(notAnId)).toBe(
      'That paper is not in your library, or you do not have access to it.',
    );
    expect(prisma.libraryItem.findMany).not.toHaveBeenCalled();
  });
});
