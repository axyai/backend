import { Logger } from '@nestjs/common';
import type { PrismaService } from '../prisma/prisma.service';
import { ALERT_KINDS, SWEEP_MS } from './alert-kinds';
import { webhookBody, webhookKind, type Delivery } from './alert-webhook';
import { AlertsService } from './alerts.service';

type Row = {
  kind: string;
  open: boolean;
  opened_at: Date | null;
  last_sent_at: Date | null;
  cleared_at: Date | null;
  summary: string | null;
};

/** Whether `row` meets a Prisma `where` of the shapes AlertsService writes: equality, null, a date, `lt`, and `OR`. */
function matches(
  row: Record<string, unknown>,
  where: Record<string, unknown>,
): boolean {
  return Object.entries(where).every(([key, condition]) => {
    if (key === 'OR')
      return (condition as Record<string, unknown>[]).some((part) =>
        matches(row, part),
      );
    const value = row[key];
    if (condition === null) return value === null;
    if (condition instanceof Date)
      return value instanceof Date && value.getTime() === condition.getTime();
    if (typeof condition === 'object' && condition && 'lt' in condition)
      return value instanceof Date && value < (condition as { lt: Date }).lt;
    return value === condition;
  });
}

/** One database shared by several copies of the server. Each call is one statement: it reads and writes the row with no await between, as Postgres does under the row's lock, so two copies' UPDATEs are applied one after the other and the second sees the first's change. */
function fakeDatabase() {
  const rows = new Map<string, Row>();
  const settings = new Map<string, unknown>();
  let down = false;
  // Each statement waits a turn, as a query would, then reads and writes its rows with no await between.
  const guard = async () => {
    await Promise.resolve();
    if (down) throw new Error("Can't reach database server");
  };
  const prisma = {
    alertState: {
      createMany: async ({ data }: { data: { kind: string }[] }) => {
        await guard();
        let count = 0;
        for (const { kind } of data)
          if (!rows.has(kind)) {
            rows.set(kind, {
              kind,
              open: false,
              opened_at: null,
              last_sent_at: null,
              cleared_at: null,
              summary: null,
            });
            count += 1;
          }
        return { count };
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: Record<string, unknown>;
        data: Partial<Row>;
      }) => {
        await guard();
        let count = 0;
        for (const row of rows.values())
          if (matches(row, where)) {
            Object.assign(row, data);
            count += 1;
          }
        return { count };
      },
      findUnique: async ({ where }: { where: { kind: string } }) => {
        await guard();
        const row = rows.get(where.kind);
        return row ? { ...row } : null;
      },
      findMany: async () => {
        await guard();
        return [...rows.values()].map((row) => ({ ...row }));
      },
    },
    platformSetting: {
      upsert: async ({
        where,
        create,
      }: {
        where: { key: string };
        create: { value: unknown };
      }) => {
        await guard();
        settings.set(where.key, create.value);
      },
      findUnique: async ({ where }: { where: { key: string } }) => {
        await guard();
        return settings.has(where.key)
          ? { value: settings.get(where.key) }
          : null;
      },
    },
  };
  return {
    prisma: prisma as unknown as PrismaService,
    rows,
    settings,
    setDown: (value: boolean) => {
      down = value;
    },
  };
}

const HOOK = 'https://hooks.slack.com/services/T000/B000/secretpart';

describe('alerts to the operators’ webhook, across copies of the server', () => {
  const saved = { ...process.env };
  let clock = Date.parse('2026-11-18T10:00:00Z');
  let posts: { url: string; body: Record<string, string> }[];
  let answer: Delivery;

  const copy = (db: ReturnType<typeof fakeDatabase>) => {
    const service = new AlertsService(db.prisma);
    service.now = () => clock;
    service.post = (url, body) => {
      posts.push({ url, body: body as Record<string, string> });
      return Promise.resolve(answer);
    };
    return service;
  };

  beforeAll(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  beforeEach(() => {
    process.env.ALERT_WEBHOOK_URL = HOOK;
    process.env.DOMAIN_NAME = 'axya.org';
    delete process.env.REDIS_URL;
    clock = Date.parse('2026-11-18T10:00:00Z');
    posts = [];
    answer = { ok: true, status: 200 };
  });
  afterAll(() => {
    process.env = saved;
    jest.restoreAllMocks();
  });

  it('sends nothing, and takes no claim, while ALERT_WEBHOOK_URL is not set', async () => {
    delete process.env.ALERT_WEBHOOK_URL;
    const db = fakeDatabase();
    expect(await copy(db).raise('dependency.redis', 'is not answering.')).toBe(
      'off',
    );
    expect(await copy(db).clear('dependency.redis')).toBe('off');
    expect(posts).toEqual([]);
    expect(db.rows.size).toBe(0);
  });

  it('sends one alert when three copies raise the same thing at once, then nothing until the period passes, then one reminder', async () => {
    const db = fakeDatabase();
    const copies = [copy(db), copy(db), copy(db)];
    const first = await Promise.all(
      copies.map((service) =>
        service.raise(
          'dependency.database',
          'is not answering: the connection timed out.',
        ),
      ),
    );
    expect(first.sort()).toEqual(['held', 'held', 'sent']);
    expect(posts).toHaveLength(1);
    expect(posts[0].url).toBe(HOOK);
    expect(posts[0].body).toEqual({
      text: '[Axya] The database is not answering: the connection timed out. https://admin.axya.org/system',
    });

    clock += 30 * 60_000;
    expect(
      await copies[1].raise('dependency.database', 'is not answering.'),
    ).toBe('held');
    expect(posts).toHaveLength(1);

    clock += ALERT_KINDS['dependency.database'].repeatMs;
    const again = await Promise.all(
      copies.map((service) =>
        service.raise('dependency.database', 'is not answering.'),
      ),
    );
    expect(again.sort()).toEqual(['held', 'held', 'reminded']);
    expect(posts).toHaveLength(2);
    expect(posts[1].body.text).toBe(
      '[Axya] Still happening since 10:00 UTC: The database is not answering. https://admin.axya.org/system',
    );
  });

  it('sends one all-clear when it clears, from whichever copy sees it first, and nothing when nothing was open', async () => {
    const db = fakeDatabase();
    const [a, b] = [copy(db), copy(db)];
    expect(await a.clear('dependency.ai')).toBe('held');
    await a.raise('dependency.ai', 'is not answering.');
    clock += 25 * 60_000;
    const cleared = await Promise.all([
      a.clear('dependency.ai'),
      b.clear('dependency.ai'),
    ]);
    expect(cleared.sort()).toEqual(['held', 'resolved']);
    expect(posts.map((post) => post.body.text)).toEqual([
      '[Axya] The AI service is not answering. https://admin.axya.org/system',
      '[Axya] Resolved after 25 minutes: The AI service is back to normal. https://admin.axya.org/system',
    ]);
    // Raised again later, it is a new alert, not a reminder.
    clock += 60_000;
    expect(await b.raise('dependency.ai', 'is not answering.')).toBe('sent');
  });

  it('gives the claim back when the webhook does not take the alert, so the next check tries again', async () => {
    const db = fakeDatabase();
    const service = copy(db);
    answer = { ok: false, status: 500 };
    expect(await service.raise('storage.gave_up', 'were given up.')).toBe(
      'failed',
    );
    answer = { ok: true, status: 200 };
    expect(await service.raise('storage.gave_up', 'were given up.')).toBe(
      'sent',
    );
    expect(posts).toHaveLength(2);
    const status = await service.status();
    expect(status.last).toMatchObject({
      kind: 'storage.gave_up',
      phase: 'alert',
      delivered: true,
      status: 200,
    });
  });

  it('falls back to this copy’s memory when the database does not answer, saying it once per period, and closes it when it clears', async () => {
    const db = fakeDatabase();
    const service = copy(db);
    db.setDown(true);
    expect(
      await service.raise('dependency.database', 'is not answering.'),
    ).toBe('sent');
    expect(
      await service.raise('dependency.database', 'is not answering.'),
    ).toBe('held');
    clock += ALERT_KINDS['dependency.database'].repeatMs + 1;
    expect(
      await service.raise('dependency.database', 'is not answering.'),
    ).toBe('reminded');
    db.setDown(false);
    expect(
      await service.clear('dependency.database', 'is answering again.'),
    ).toBe('resolved');
    expect(
      await service.clear('dependency.database', 'is answering again.'),
    ).toBe('held');
    expect(posts.at(-1)?.body.text).toMatch(
      /^\[Axya\] Resolved after 60 minutes: The database is answering again\./,
    );
  });

  it('takes the claim in Redis when the database does not answer and REDIS_URL is set, so copies still say it once', async () => {
    const db = fakeDatabase();
    const store = new Map<string, { value: string; until: number }>();
    const live = (key: string) => {
      const entry = store.get(key);
      return entry && entry.until > clock ? entry : null;
    };
    const redis = {
      command: async (parts: string[]) => {
        await Promise.resolve();
        const [name, key, value, ...flags] = parts;
        if (name === 'GET') return live(key)?.value ?? null;
        if (name === 'DEL') {
          let removed = 0;
          for (const name of parts.slice(1))
            if (store.delete(name)) removed += 1;
          return removed;
        }
        if (flags.includes('NX') && live(key)) return null;
        const px = flags.indexOf('PX');
        store.set(key, {
          value,
          until: px >= 0 ? clock + Number(flags[px + 1]) : Infinity,
        });
        return 'OK';
      },
    };
    const copies = [copy(db), copy(db)];
    for (const service of copies)
      (service as unknown as { redisClient: unknown }).redisClient = redis;
    db.setDown(true);
    const raised = await Promise.all(
      copies.map((service) =>
        service.raise('dependency.database', 'is not answering.'),
      ),
    );
    expect(raised.sort()).toEqual(['held', 'sent']);
    clock += ALERT_KINDS['dependency.database'].repeatMs + 1;
    const again = await Promise.all(
      copies.map((service) =>
        service.raise('dependency.database', 'is not answering.'),
      ),
    );
    expect(again.sort()).toEqual(['held', 'reminded']);
    db.setDown(false);
    const cleared = await Promise.all(
      copies.map((service) =>
        service.clear('dependency.database', 'is answering again.'),
      ),
    );
    expect(cleared.sort()).toEqual(['held', 'resolved']);
    expect(posts).toHaveLength(3);
  });

  it('gives the checks to one copy per period', async () => {
    const db = fakeDatabase();
    const [a, b] = [copy(db), copy(db)];
    const turns = await Promise.all([a.claimSweep(), b.claimSweep()]);
    expect(turns.filter(Boolean)).toHaveLength(1);
    clock += SWEEP_MS;
    expect(await b.claimSweep()).toBe(true);
    expect(await a.claimSweep()).toBe(false);
  });

  it('tells the System page what is set up, open, and last sent, never the address', async () => {
    const db = fakeDatabase();
    const service = copy(db);
    await service.raise(
      'mail.bounces',
      'are at 6.0% of 200 messages sent to someone@example.org.',
    );
    const status = await service.status();
    expect(status).toMatchObject({
      configured: true,
      destination: 'slack',
      every_minutes: 5,
      open: [{ kind: 'mail.bounces', subject: 'Mail bounces' }],
      last: { kind: 'mail.bounces', subject: 'Mail bounces', phase: 'alert' },
    });
    const text =
      JSON.stringify(status) + JSON.stringify(posts.map((post) => post.body));
    expect(text).not.toContain('secretpart');
    expect(text).not.toContain('someone@example.org');
  });
});

describe('the webhook’s shape', () => {
  it('is chosen by the address’s host', () => {
    expect(webhookKind('https://hooks.slack.com/services/a/b/c')).toBe('slack');
    expect(webhookKind('https://discord.com/api/webhooks/1/abc')).toBe(
      'discord',
    );
    expect(webhookKind('https://discordapp.com/api/webhooks/1/abc')).toBe(
      'discord',
    );
    expect(webhookKind('https://chat.example.org/hooks/1')).toBe('webhook');
    expect(webhookKind('')).toBeNull();
    expect(webhookKind('not an address')).toBeNull();
    expect(webhookKind('http://localhost:9000/hook', true)).toBeNull();
    expect(webhookKind('http://localhost:9000/hook', false)).toBe('webhook');
  });

  it('is the field each service reads, both for any other, and never pings anyone on Discord', () => {
    expect(webhookBody('slack', 'hi')).toEqual({ text: 'hi' });
    expect(webhookBody('discord', 'hi')).toEqual({
      content: 'hi',
      allowed_mentions: { parse: [] },
    });
    expect(webhookBody('webhook', 'hi')).toEqual({ text: 'hi', content: 'hi' });
    expect(webhookBody('discord', 'x'.repeat(5000)).content).toHaveLength(1900);
  });
});
