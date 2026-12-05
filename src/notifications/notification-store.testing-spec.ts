/**
 * Test helpers only (the name keeps it out of the build and the test list). An in-memory stand-in for the tables notifications use, with a small evaluator for the where clauses the services write, so rows can be raised, grouped, listed, read, mailed, and pushed without a database. Whether a person may still see what a row is about (notifications.service.ts `visibleTo`, a clause over relations) is answered by the test's own `visible` function.
 */
import { randomUUID } from 'crypto';
import type { PrismaService } from '../prisma/prisma.service';

type Row = Record<string, unknown>;

const isDate = (value: unknown): value is Date => value instanceof Date;
const same = (a: unknown, b: unknown) =>
  isDate(a) && isDate(b) ? a.getTime() === b.getTime() : a === b;
const time = (value: unknown) =>
  isDate(value) ? value.getTime() : Number(value);

export interface World {
  /** Whether `userId` may still see what this row is about. */
  visible: (row: Row, userId: string) => boolean;
}

function matchField(value: unknown, condition: unknown): boolean {
  if (condition === null) return value === null || value === undefined;
  if (isDate(condition) || typeof condition !== 'object')
    return same(value ?? null, condition);
  const ops = condition as Record<string, unknown>;
  for (const [op, arg] of Object.entries(ops)) {
    if (op === 'not') {
      if (
        arg === null
          ? value === null || value === undefined
          : matchField(value, arg)
      )
        return false;
    } else if (op === 'in') {
      if (!(arg as unknown[]).some((entry) => same(value, entry))) return false;
    } else if (op === 'equals') {
      if (!same(value, arg)) return false;
    } else if (op === 'lte') {
      if (value === null || value === undefined || time(value) > time(arg))
        return false;
    } else if (op === 'lt') {
      if (value === null || value === undefined || time(value) >= time(arg))
        return false;
    } else if (op === 'gte') {
      if (value === null || value === undefined || time(value) < time(arg))
        return false;
    } else if (op === 'gt') {
      if (value === null || value === undefined || time(value) <= time(arg))
        return false;
    } else if (op === 'mode') {
      continue;
    } else return false;
  }
  return true;
}

export function matches(
  row: Row,
  where: Record<string, unknown> | undefined,
  world: World,
): boolean {
  if (!where) return true;
  for (const [key, condition] of Object.entries(where)) {
    if (condition === undefined) continue;
    if (key === 'AND') {
      const list = condition as Record<string, unknown>[];
      // visibleTo's clause over relations: answered by the world.
      if (JSON.stringify(list).includes('"chat"')) {
        if (!world.visible(row, String(where.user_id ?? row.user_id)))
          return false;
      } else if (!list.every((part) => matches(row, part, world))) return false;
    } else if (key === 'OR') {
      if (
        !(condition as Record<string, unknown>[]).some((part) =>
          matches(row, part, world),
        )
      )
        return false;
    } else if (key === 'NOT') {
      const list = Array.isArray(condition) ? condition : [condition];
      if (
        list.some((part) =>
          matches(row, part as Record<string, unknown>, world),
        )
      )
        return false;
    } else if (!matchField(row[key], condition)) return false;
  }
  return true;
}

function sortRows(rows: Row[], orderBy: unknown): Row[] {
  const orders = (
    Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : []
  ) as Record<string, 'asc' | 'desc'>[];
  return [...rows].sort((a, b) => {
    for (const order of orders) {
      const [key, dir] = Object.entries(order)[0];
      const x = a[key];
      const y = b[key];
      const cmp =
        isDate(x) || isDate(y)
          ? time(x) - time(y)
          : x === y
            ? 0
            : String(x) < String(y)
              ? -1
              : 1;
      const signed =
        typeof x === 'number' && typeof y === 'number' ? x - y : cmp;
      if (signed !== 0) return dir === 'desc' ? -signed : signed;
    }
    return 0;
  });
}

/** One table: the Prisma methods the notification code calls. */
function table(
  rows: Row[],
  world: World,
  defaults: () => Row,
  unique: string[][] = [],
) {
  const find = (where?: Record<string, unknown>) =>
    rows.filter((row) => matches(row, where, world));
  const conflict = (candidate: Row, except?: Row) =>
    unique.some((keys) =>
      rows.some(
        (row) =>
          row !== except &&
          keys.every(
            (key) =>
              candidate[key] !== null &&
              candidate[key] !== undefined &&
              same(row[key], candidate[key]),
          ),
      ),
    );
  const uniqueWhere = (where: Record<string, unknown>) => {
    const flat: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(where))
      if (
        value &&
        typeof value === 'object' &&
        !isDate(value) &&
        !Array.isArray(value)
      )
        Object.assign(flat, value);
      else flat[key] = value;
    return flat;
  };
  const withInclude = (
    row: Row | undefined,
    args?: { include?: Record<string, unknown> },
  ) =>
    row
      ? {
          ...row,
          ...(args?.include?.actor ? { actor: row.__actor ?? null } : {}),
        }
      : null;
  const apply = (row: Row, data: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(data)) {
      if (
        value &&
        typeof value === 'object' &&
        !isDate(value) &&
        !Array.isArray(value) &&
        'increment' in value
      )
        row[key] =
          Number(row[key] ?? 0) +
          Number((value as { increment: number }).increment);
      else row[key] = value;
    }
    return row;
  };
  return {
    rows,
    findFirst: jest.fn(
      (
        args: {
          where?: Record<string, unknown>;
          orderBy?: unknown;
          include?: Record<string, unknown>;
        } = {},
      ) =>
        Promise.resolve(
          withInclude(sortRows(find(args.where), args.orderBy)[0], args),
        ),
    ),
    findUnique: jest.fn(
      (args: {
        where: Record<string, unknown>;
        include?: Record<string, unknown>;
      }) =>
        Promise.resolve(withInclude(find(uniqueWhere(args.where))[0], args)),
    ),
    findMany: jest.fn(
      (
        args: {
          where?: Record<string, unknown>;
          orderBy?: unknown;
          skip?: number;
          take?: number;
          include?: Record<string, unknown>;
        } = {},
      ) => {
        const sorted = sortRows(find(args.where), args.orderBy);
        return Promise.resolve(
          sorted
            .slice(
              args.skip ?? 0,
              (args.skip ?? 0) + (args.take ?? sorted.length),
            )
            .map((row) => withInclude(row, args)),
        );
      },
    ),
    count: jest.fn((args: { where?: Record<string, unknown> } = {}) =>
      Promise.resolve(find(args.where).length),
    ),
    create: jest.fn(
      (args: { data: Row; include?: Record<string, unknown> }) => {
        const row = { ...defaults(), ...args.data };
        if (conflict(row))
          return Promise.reject(
            Object.assign(new Error('unique'), { code: 'P2002' }),
          );
        rows.push(row);
        return Promise.resolve(withInclude(row, args));
      },
    ),
    update: jest.fn(
      (args: {
        where: Record<string, unknown>;
        data: Row;
        include?: Record<string, unknown>;
      }) => {
        const row = find(uniqueWhere(args.where))[0];
        if (!row)
          return Promise.reject(
            Object.assign(new Error('missing'), { code: 'P2025' }),
          );
        return Promise.resolve(withInclude(apply(row, args.data), args));
      },
    ),
    updateMany: jest.fn(
      (args: { where?: Record<string, unknown>; data: Row }) => {
        const hit = find(args.where);
        for (const row of hit) apply(row, args.data);
        return Promise.resolve({ count: hit.length });
      },
    ),
    upsert: jest.fn(
      (args: { where: Record<string, unknown>; create: Row; update: Row }) => {
        const row = find(uniqueWhere(args.where))[0];
        if (row) return Promise.resolve(apply(row, args.update));
        const created = { ...defaults(), ...args.create };
        rows.push(created);
        return Promise.resolve(created);
      },
    ),
    delete: jest.fn((args: { where: Record<string, unknown> }) => {
      const row = find(uniqueWhere(args.where))[0];
      rows.splice(rows.indexOf(row), 1);
      return Promise.resolve(row);
    }),
    deleteMany: jest.fn((args: { where?: Record<string, unknown> } = {}) => {
      const hit = find(args.where);
      for (const row of hit) rows.splice(rows.indexOf(row), 1);
      return Promise.resolve({ count: hit.length });
    }),
  };
}

export interface Person {
  id: string;
  email: string;
  username: string;
  full_name: string;
  avatar_url?: string | null;
  suspended_at?: Date | null;
}

/** The notification tables, people, and their preferences, in memory. Other models are jest.fn()s resolving to null unless a test sets them. */
export function notificationStore(
  people: Person[],
  world: World = { visible: () => true },
) {
  const now = () => new Date();
  const notifications = table(
    [],
    world,
    () => ({
      id: randomUUID(),
      rank: 1,
      actor_id: null,
      actor_ids: [],
      chat_id: null,
      project_id: null,
      panel_id: null,
      pdf_id: null,
      library_id: null,
      subject: null,
      excerpt: null,
      link: null,
      group_key: null,
      count: 1,
      dedupe_key: null,
      read_at: null,
      dismissed_at: null,
      email_due_at: null,
      emailed_at: null,
      pushed_at: null,
      created_at: now(),
      occurred_at: now(),
    }),
    [['user_id', 'dedupe_key']],
  );
  const userRows: Row[] = people.map((person) => ({
    avatar_url: null,
    suspended_at: null,
    ...person,
  }));
  const users = table(userRows, world, () => ({}));
  const settings = table([], world, () => ({
    channels: {},
    digest: 'hourly',
    quiet_start: null,
    quiet_end: null,
    time_zone: 'UTC',
    created_at: now(),
    updated_at: now(),
  }));
  const mutes = table([], world, () => ({
    id: randomUUID(),
    chat_id: null,
    project_id: null,
    created_at: now(),
  }));
  const subscriptions = table([], world, () => ({
    id: randomUUID(),
    user_agent: null,
    expires_at: null,
    failures: 0,
    last_success_at: null,
    created_at: now(),
  }));
  const unsubscribes = table([], world, () => ({ used_at: now() }), [
    ['token_id'],
  ]);
  const preferences = table([], world, () => ({
    email_notifications: true,
    timezone: 'UTC',
  }));
  // A row's actor, as `include: { actor }` returns it.
  const actorOf = (row: Row) =>
    userRows.find((user) => user.id === row.actor_id) ?? null;
  const attach = <T extends ReturnType<typeof table>>(t: T) => {
    for (const name of [
      'findFirst',
      'findMany',
      'findUnique',
      'create',
      'update',
    ] as const) {
      const original = t[name].getMockImplementation()!;
      t[name].mockImplementation(((...args: unknown[]) =>
        Promise.resolve(
          (original as (...a: unknown[]) => Promise<unknown>)(...args),
        ).then((result) => {
          const fix = (row: unknown) =>
            row && typeof row === 'object' && 'actor' in (row as Row)
              ? { ...(row as Row), actor: actorOf(row as Row) }
              : row;
          return Array.isArray(result) ? result.map(fix) : fix(result);
        })) as never);
    }
    return t;
  };
  const others: Record<string, Record<string, jest.Mock>> = {};
  const models: Record<string, unknown> = {
    notification: attach(notifications),
    user: users,
    notificationSetting: settings,
    notificationMute: mutes,
    pushSubscription: subscriptions,
    notificationUnsubscribe: unsubscribes,
    userPreference: preferences,
  };
  const prisma = new Proxy(models, {
    get: (target, name: string) =>
      target[name] ??
      (others[name] ??= new Proxy({} as Record<string, jest.Mock>, {
        get: (methods, method: string) =>
          (methods[method] ??= jest.fn().mockResolvedValue(null)),
      })),
  }) as unknown as PrismaService;
  return {
    prisma,
    /** The same object, typed as mocks, for a test to set what another model answers. */
    mock: prisma as unknown as Record<string, Record<string, jest.Mock>>,
    notifications,
    users,
    settings,
    mutes,
    subscriptions,
    unsubscribes,
    preferences,
    others,
  };
}
