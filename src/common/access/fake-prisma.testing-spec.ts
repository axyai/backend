/**
 * Test helpers only (the name keeps it out of the build and out of the test list). A stand-in for Prisma made of jest.fn()s that never connects to anything, plus a small in-memory world of chats, projects, and the things in them, so access rules can be tested against realistic rows.
 */
import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import type { PrismaService } from '../../prisma/prisma.service';

export type Mocks = Record<string, Record<string, jest.Mock>>;

/** Every model method is a jest.fn that resolves to null unless a test says otherwise. */
export function fakePrisma(): { prisma: PrismaService; mocks: Mocks } {
  const models: Mocks = {};
  const mocks = new Proxy<Mocks>(
    {},
    {
      get: (_target, model: string) =>
        (models[model] ??= new Proxy({} as Record<string, jest.Mock>, {
          get: (methods, method: string) =>
            (methods[method] ??= jest.fn().mockResolvedValue(null)),
        })),
    },
  );
  return { prisma: mocks as unknown as PrismaService, mocks };
}

export const ids = {
  owner: '11111111-1111-4111-8111-111111111111',
  admin: '22222222-2222-4222-8222-222222222222',
  editor: '33333333-3333-4333-8333-333333333333',
  viewer: '44444444-4444-4444-8444-444444444444',
  stranger: '55555555-5555-4555-8555-555555555555',
  inactive: '66666666-6666-4666-8666-666666666666',
  participant: '77777777-7777-4777-8777-777777777777',
  project: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  otherProject: 'abababab-abab-4bab-8bab-abababababab',
  chat: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  otherChat: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  missing: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  message: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
  otherMessage: 'efefefef-efef-4fef-8fef-efefefefefef',
  pdf: 'f0f0f0f0-f0f0-40f0-80f0-f0f0f0f0f0f0',
  otherPdf: 'f1f1f1f1-f1f1-41f1-81f1-f1f1f1f1f1f1',
  panel: 'f2f2f2f2-f2f2-42f2-82f2-f2f2f2f2f2f2',
  highlight: 'f3f3f3f3-f3f3-43f3-83f3-f3f3f3f3f3f3',
  otherHighlight: 'f4f4f4f4-f4f4-44f4-84f4-f4f4f4f4f4f4',
};

interface WorldChat {
  id: string;
  created_by: string | null;
  project_id: string | null;
  participants: string[];
}

interface WorldProject {
  id: string;
  created_by: string;
  members: Array<{ id: string; user_id: string; role: string; status: string }>;
}

/**
 * Two chats and two projects. The chat belongs to the project, is owned by `owner`, and has `participant` in it; the other chat is owned by `stranger`. The project is owned by `owner` with an active admin, editor, and viewer and an inactive editor; the other project is owned by `stranger`.
 */
export function world() {
  const chats: WorldChat[] = [
    {
      id: ids.chat,
      created_by: ids.owner,
      project_id: ids.project,
      participants: [ids.owner, ids.participant],
    },
    {
      id: ids.otherChat,
      created_by: ids.stranger,
      project_id: null,
      participants: [ids.stranger],
    },
  ];
  const projects: WorldProject[] = [
    {
      id: ids.project,
      created_by: ids.owner,
      members: [
        { id: 'm-admin', user_id: ids.admin, role: 'admin', status: 'active' },
        {
          id: 'm-editor',
          user_id: ids.editor,
          role: 'editor',
          status: 'active',
        },
        {
          id: 'm-viewer',
          user_id: ids.viewer,
          role: 'viewer',
          status: 'active',
        },
        {
          id: 'm-inactive',
          user_id: ids.inactive,
          role: 'editor',
          status: 'inactive',
        },
      ],
    },
    { id: ids.otherProject, created_by: ids.stranger, members: [] },
  ];
  const messages = [
    {
      id: ids.message,
      chat_id: ids.chat,
      user_id: ids.participant,
      role: 'user',
    },
    {
      id: ids.otherMessage,
      chat_id: ids.otherChat,
      user_id: ids.stranger,
      role: 'user',
    },
  ];
  const pdfs = [
    {
      id: ids.pdf,
      chat_id: ids.chat,
      uploaded_by: ids.participant,
      s3_key: `test/pdfs/usr_${ids.participant}/chat_${ids.chat}/1_a.pdf`,
    },
    {
      id: ids.otherPdf,
      chat_id: ids.otherChat,
      uploaded_by: ids.stranger,
      s3_key: `test/pdfs/usr_${ids.stranger}/chat_${ids.otherChat}/1_b.pdf`,
    },
  ];
  const panels = [{ id: ids.panel, chat_id: ids.chat, created_by: ids.owner }];
  const highlights = [
    {
      id: ids.highlight,
      created_by: ids.participant,
      pdf_id: ids.pdf,
      pdf: { chat_id: ids.chat },
    },
    {
      id: ids.otherHighlight,
      created_by: ids.stranger,
      pdf_id: ids.otherPdf,
      pdf: { chat_id: ids.otherChat },
    },
  ];

  const fake = fakePrisma();
  const { mocks } = fake;

  type Where = { where: { id: string } };
  type ChatArgs = Where & {
    select?: {
      participants?: { where: { user_id: string } };
      project?: {
        select: { members: { where: { user_id: string; status?: string } } };
      };
    };
  };
  type ProjectArgs = Where & {
    select?: { members?: { where: { user_id: string; status?: string } } };
  };

  mocks.chat.findUnique.mockImplementation((args: ChatArgs) => {
    const chat = chats.find((c) => c.id === args.where.id);
    if (!chat) return Promise.resolve(null);
    const userId = args.select?.participants?.where.user_id;
    // The chat's project comes back only when it is selected, with its members filtered the way the query asks, as Prisma would.
    const memberFilter = args.select?.project?.select.members.where;
    const project = projects.find((p) => p.id === chat.project_id);
    return Promise.resolve({
      ...chat,
      participants: chat.participants
        .filter((p) => p === userId)
        .map((p) => ({ id: `cp-${p}` })),
      ...(args.select?.project
        ? {
            project: project
              ? {
                  created_by: project.created_by,
                  members: project.members.filter(
                    (m) =>
                      m.user_id === memberFilter?.user_id &&
                      (!memberFilter?.status ||
                        m.status === memberFilter.status),
                  ),
                }
              : null,
          }
        : {}),
    });
  });
  mocks.project.findUnique.mockImplementation((args: ProjectArgs) => {
    const project = projects.find((p) => p.id === args.where.id);
    if (!project) return Promise.resolve(null);
    const filter = args.select?.members?.where;
    return Promise.resolve({
      ...project,
      members: project.members.filter(
        (m) =>
          m.user_id === filter?.user_id &&
          (filter.status === undefined || m.status === filter.status),
      ),
    });
  });
  const byId =
    <T extends { id: string }>(rows: T[]) =>
    (args: Where) =>
      Promise.resolve(rows.find((row) => row.id === args.where.id) ?? null);
  mocks.message.findUnique.mockImplementation(byId(messages));
  mocks.pDF.findUnique.mockImplementation(byId(pdfs));
  mocks.panel.findUnique.mockImplementation(byId(panels));
  mocks.pDFHighlight.findUnique.mockImplementation(byId(highlights));
  mocks.projectMember.findUnique.mockImplementation((args: Where) =>
    Promise.resolve(
      projects
        .flatMap((p) => p.members.map((m) => ({ ...m, project_id: p.id })))
        .find((m) => m.id === args.where.id) ?? null,
    ),
  );

  return { ...fake, chats, projects };
}

/** The first argument of a mock's first call, typed by the caller. */
export function firstArg<T>(mock: jest.Mock): T {
  return (mock.mock.calls as unknown[][])[0][0] as T;
}

/** Runs a body through the same pipe the app uses: whitelisting and transforming. */
export function pipeBody<T>(
  metatype: new () => T,
  value: unknown,
  type: 'body' | 'query' = 'body',
): Promise<T> {
  const pipe = new ValidationPipe({ whitelist: true, transform: true });
  return pipe.transform(value, { type, metatype }) as Promise<T>;
}

/** The messages the pipe answers with when it refuses a body, or an empty list when it accepts it. */
export async function pipeErrors(
  metatype: new () => unknown,
  value: unknown,
  type: 'body' | 'query' = 'body',
): Promise<string[]> {
  try {
    await pipeBody(metatype, value, type);
    return [];
  } catch (error) {
    if (error instanceof BadRequestException) {
      const body = error.getResponse() as { message?: string | string[] };
      return Array.isArray(body.message)
        ? body.message
        : [String(body.message)];
    }
    throw error;
  }
}

/** Every route on a controller as "METHOD path". */
export function routesOf(controller: new (...args: never[]) => unknown) {
  const methods = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'];
  return Object.getOwnPropertyNames(controller.prototype)
    .filter((name) => name !== 'constructor')
    .map((name) => {
      const handler = (controller.prototype as Record<string, unknown>)[name];
      const path = Reflect.getMetadata(PATH_METADATA, handler as object) as
        string | undefined;
      const method = Reflect.getMetadata(METHOD_METADATA, handler as object) as
        number | undefined;
      return path === undefined || method === undefined
        ? null
        : `${methods[method]} ${path}`;
    })
    .filter(Boolean);
}

type Row = Record<string, unknown>;

/** Whether a row matches a Prisma `where` of plain values and `{ lt, lte, gt, gte }` ranges, which is all the AI layer's queries use. */
function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([field, want]) => {
    const have = row[field];
    // A column a test row leaves out reads as null, as an unset column does.
    if (want === null) return have === null || have === undefined;
    if (want && typeof want === 'object' && !(want instanceof Date)) {
      const range = want as Record<string, Date | number>;
      const value = have as Date | number;
      if ('not' in range && (have ?? null) === (range.not ?? null))
        return false;
      return (
        (range.lt === undefined || value < range.lt) &&
        (range.lte === undefined || value <= range.lte) &&
        (range.gt === undefined || value > range.gt) &&
        (range.gte === undefined || value >= range.gte)
      );
    }
    return have === want;
  });
}

/** Rows sorted the way a Prisma `orderBy` (one field or a list) asks. */
function ordered(rows: Row[], orderBy?: Row | Row[]): Row[] {
  const keys = (Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : [])
    .map((o) => Object.entries(o)[0])
    .filter(Boolean);
  return [...rows].sort((a, b) => {
    for (const [field, dir] of keys) {
      const x = a[field] as number | string | Date;
      const y = b[field] as number | string | Date;
      if (x < y) return dir === 'desc' ? 1 : -1;
      if (x > y) return dir === 'desc' ? -1 : 1;
    }
    return 0;
  });
}

/**
 * The tables the AI layer writes, in memory, on top of a `world()`: messages (seeded with the world's two, given content and times), people with their plans, model keys, preferences, usage rows, and platform settings. Each new message is a second later than the one before, so "oldest first" is never a tie. Returns the arrays, so tests can look at what was stored.
 */
export function aiStore(w: ReturnType<typeof world>) {
  const { mocks } = w;
  let clock = Date.parse('2026-11-01T00:00:00Z');
  const tick = () => new Date((clock += 1_000));
  let nextId = 1;
  const uuid = () =>
    `00000000-0000-4000-8000-${String(nextId++).padStart(12, '0')}`;

  const messages: Row[] = [
    {
      id: ids.message,
      chat_id: ids.chat,
      user_id: ids.participant,
      role: 'user',
      content: 'An earlier question.',
      parent_message_id: null,
      status: 'complete',
      client_message_id: null,
      created_at: tick(),
    },
    {
      id: ids.otherMessage,
      chat_id: ids.otherChat,
      user_id: ids.stranger,
      role: 'user',
      content: 'A question in another chat.',
      parent_message_id: null,
      status: 'complete',
      client_message_id: null,
      created_at: tick(),
    },
  ];
  const users: Row[] = Object.entries(ids).map(([name, id]) => ({
    id,
    email: `${name}@example.com`,
    username: name,
    full_name: name,
    avatar_url: null,
    subscription_tier: 'free',
    subscription_status: 'active',
  }));
  const keys: Row[] = [];
  const preferences: Row[] = [];
  const usage: Row[] = [];
  const settings: Row[] = [];
  const chatUpdates: Row[] = [];

  const author = (row: Row) => {
    const user = users.find((u) => u.id === row.user_id);
    return user
      ? {
          id: user.id,
          username: user.username,
          full_name: user.full_name,
          avatar_url: user.avatar_url,
        }
      : null;
  };
  const withUser = (row: Row, args: { include?: { user?: unknown } }) =>
    args.include?.user ? { ...row, user: author(row) } : { ...row };

  type Find = {
    where?: Row;
    orderBy?: Row | Row[];
    take?: number;
    include?: { user?: unknown };
  };
  mocks.message.create.mockImplementation(
    (args: { data: Row; include?: { user?: unknown } }) => {
      const data = args.data;
      if (
        data.client_message_id &&
        messages.some(
          (m) =>
            m.chat_id === data.chat_id &&
            m.client_message_id === data.client_message_id,
        )
      )
        return Promise.reject(
          Object.assign(new Error('Unique constraint failed'), {
            code: 'P2002',
          }),
        );
      const row: Row = {
        id: uuid(),
        parent_message_id: null,
        status: 'complete',
        client_message_id: null,
        model: null,
        provider: null,
        prompt_tokens: null,
        completion_tokens: null,
        key_source: null,
        is_edited: false,
        ...data,
        created_at: tick(),
      };
      messages.push(row);
      return Promise.resolve(withUser(row, args));
    },
  );
  mocks.message.findFirst.mockImplementation((args: Find) => {
    const row = ordered(
      messages.filter((m) => matches(m, args.where)),
      args.orderBy,
    )[0];
    return Promise.resolve(row ? withUser(row, args) : null);
  });
  mocks.message.findMany.mockImplementation((args: Find) => {
    const rows = ordered(
      messages.filter((m) => matches(m, args.where)),
      args.orderBy,
    );
    return Promise.resolve(
      rows.slice(0, args.take ?? rows.length).map((r) => withUser(r, args)),
    );
  });
  mocks.chat.update.mockImplementation((args: { where: Row; data: Row }) => {
    chatUpdates.push({ ...args.where, ...args.data });
    return Promise.resolve({ id: args.where.id });
  });
  mocks.user.findUnique.mockImplementation((args: { where: Row }) =>
    Promise.resolve(users.find((u) => u.id === args.where.id) ?? null),
  );

  type KeyWhere = {
    id?: string;
    user_id_provider?: { user_id: string; provider: string };
  };
  const keyFor = (where: KeyWhere) =>
    keys.find((k) =>
      where.id
        ? k.id === where.id
        : k.user_id === where.user_id_provider?.user_id &&
          k.provider === where.user_id_provider?.provider,
    );
  mocks.aiProviderKey.findMany.mockImplementation((args: Find) =>
    Promise.resolve(
      ordered(
        keys.filter((k) => matches(k, args.where)),
        args.orderBy,
      ).map((k) => ({ ...k })),
    ),
  );
  mocks.aiProviderKey.findUnique.mockImplementation(
    (args: { where: KeyWhere }) => {
      const row = keyFor(args.where);
      return Promise.resolve(row ? { ...row } : null);
    },
  );
  mocks.aiProviderKey.upsert.mockImplementation(
    (args: { where: KeyWhere; create: Row; update: Row }) => {
      const found = keyFor(args.where);
      if (found) Object.assign(found, args.update);
      const row = found ?? {
        id: uuid(),
        created_at: tick(),
        last_used_at: null,
        base_url: null,
        ...args.create,
      };
      if (!found) keys.push(row);
      return Promise.resolve({ ...row });
    },
  );
  mocks.aiProviderKey.update.mockImplementation(
    (args: { where: KeyWhere; data: Row }) => {
      const row = keyFor(args.where);
      if (row) Object.assign(row, args.data);
      return Promise.resolve(row ? { ...row } : null);
    },
  );
  mocks.aiProviderKey.deleteMany.mockImplementation((args: { where: Row }) => {
    const gone = keys.filter((k) => matches(k, args.where));
    for (const row of gone) keys.splice(keys.indexOf(row), 1);
    return Promise.resolve({ count: gone.length });
  });

  mocks.aiPreference.findUnique.mockImplementation((args: { where: Row }) => {
    const row = preferences.find((p) => p.user_id === args.where.user_id);
    return Promise.resolve(row ? { ...row } : null);
  });
  mocks.aiPreference.upsert.mockImplementation(
    (args: { where: Row; create: Row; update: Row }) => {
      let row = preferences.find((p) => p.user_id === args.where.user_id);
      if (row) Object.assign(row, args.update);
      else {
        row = { id: uuid(), ...args.create };
        preferences.push(row);
      }
      return Promise.resolve({ ...row });
    },
  );
  mocks.aiPreference.updateMany.mockImplementation(
    (args: { where: Row; data: Row }) => {
      const rows = preferences.filter((p) => matches(p, args.where));
      for (const row of rows) Object.assign(row, args.data);
      return Promise.resolve({ count: rows.length });
    },
  );

  mocks.aiUsage.create.mockImplementation((args: { data: Row }) => {
    const row = { id: uuid(), created_at: tick(), ...args.data };
    usage.push(row);
    return Promise.resolve(row);
  });

  mocks.platformSetting.findUnique.mockImplementation((args: { where: Row }) =>
    Promise.resolve(settings.find((s) => s.key === args.where.key) ?? null),
  );
  mocks.platformSetting.upsert.mockImplementation(
    (args: { where: Row; create: Row; update: Row }) => {
      let row = settings.find((s) => s.key === args.where.key);
      if (row) Object.assign(row, args.update, { updated_at: tick() });
      else {
        row = { ...args.create, updated_at: tick() };
        settings.push(row);
      }
      return Promise.resolve({ ...row });
    },
  );

  const { planUsage, planOverrides } = planStore(mocks);

  return {
    messages,
    users,
    keys,
    preferences,
    usage,
    settings,
    chatUpdates,
    planUsage,
    planOverrides,
  };
}

/**
 * The plan tables in memory (plan_usage and plan_overrides), with the conditional update PlanLimitsService counts with: an `updateMany` whose `used: { lte }` or `used: { gte }` decides whether the row changes, as Postgres does. Each call settles in turn, so two requests racing for the last message are decided the way the database decides them.
 */
export function planStore(mocks: Mocks) {
  const planUsage: Row[] = [];
  const planOverrides: Row[] = [];
  const day = (value: unknown) => new Date(value as Date).getTime();
  type UsageWhere = {
    user_id: string;
    measure: string;
    period: Date;
    used?: { lte?: number; gte?: number };
  };
  const rowFor = (where: UsageWhere) =>
    planUsage.find(
      (r) =>
        r.user_id === where.user_id &&
        r.measure === where.measure &&
        day(r.period) === day(where.period),
    );
  mocks.planUsage.updateMany.mockImplementation(
    (args: { where: UsageWhere; data: { used: Row } }) => {
      const row = rowFor(args.where);
      const used = args.where.used;
      if (
        !row ||
        (used?.lte !== undefined && (row.used as number) > used.lte) ||
        (used?.gte !== undefined && (row.used as number) < used.gte)
      )
        return Promise.resolve({ count: 0 });
      const change = args.data.used as {
        increment?: number;
        decrement?: number;
      };
      row.used =
        (row.used as number) +
        (change.increment ?? 0) -
        (change.decrement ?? 0);
      return Promise.resolve({ count: 1 });
    },
  );
  mocks.planUsage.findUnique.mockImplementation(
    (args: { where: { user_id_measure_period: UsageWhere } }) => {
      const row = rowFor(args.where.user_id_measure_period);
      return Promise.resolve(row ? { ...row } : null);
    },
  );
  mocks.planUsage.create.mockImplementation(
    (args: { data: UsageWhere & { used: number } }) => {
      if (rowFor(args.data))
        return Promise.reject(
          Object.assign(new Error('Unique constraint failed'), {
            code: 'P2002',
          }),
        );
      const row = { ...args.data };
      planUsage.push(row);
      return Promise.resolve({ ...row });
    },
  );
  mocks.planUsage.findMany.mockImplementation(
    (args: { where: { user_id: string; period: Date } }) =>
      Promise.resolve(
        planUsage
          .filter(
            (r) =>
              r.user_id === args.where.user_id &&
              day(r.period) === day(args.where.period),
          )
          .map((r) => ({ ...r })),
      ),
  );
  mocks.planOverride.findUnique.mockImplementation(
    (args: { where: { user_id: string } }) =>
      Promise.resolve(
        planOverrides.find((o) => o.user_id === args.where.user_id) ?? null,
      ),
  );
  return { planUsage, planOverrides };
}
