/**
 * Test helpers only (the name keeps it out of the build and out of the test list). A small in-memory stand-in for the recordings tables, with the few Prisma calls the service and the worker make, so the worker's claims, leases, pieces, and passages can be tested as they behave over a real table: conditional updates count the rows they changed, and two workers over one store see each other's writes.
 */
import type { PrismaService } from '../../prisma/prisma.service';

type Row = Record<string, unknown>;
type Where = Record<string, unknown>;

/** Whether a row satisfies a Prisma where: equality, null, `in`, `not`, `lt`, `lte`, `gt`, `gte`, and `AND`, `OR`, `NOT`. */
export function matches(row: Row, where: Where | undefined): boolean {
  if (!where) return true;
  return Object.entries(where).every(([key, condition]) => {
    if (key === 'AND')
      return (condition as Where[]).every((w) => matches(row, w));
    if (key === 'OR')
      return (condition as Where[]).some((w) => matches(row, w));
    if (key === 'NOT') return !matches(row, condition as Where);
    const value = row[key];
    if (
      condition === null ||
      typeof condition !== 'object' ||
      condition instanceof Date
    )
      return same(value, condition);
    const c = condition as Record<string, unknown>;
    if ('some' in c) return true;
    if ('in' in c && !(c.in as unknown[]).some((v) => same(value, v)))
      return false;
    if ('not' in c) {
      const not = c.not;
      if (not !== null && typeof not === 'object' && !(not instanceof Date)) {
        if (matches(row, { [key]: not })) return false;
      } else if (same(value, not)) return false;
    }
    const n = (v: unknown) => (v instanceof Date ? v.getTime() : (v as number));
    if ('lt' in c && !(value != null && n(value) < n(c.lt))) return false;
    if ('lte' in c && !(value != null && n(value) <= n(c.lte))) return false;
    if ('gt' in c && !(value != null && n(value) > n(c.gt))) return false;
    if ('gte' in c && !(value != null && n(value) >= n(c.gte))) return false;
    return true;
  });
}

const same = (a: unknown, b: unknown) =>
  a instanceof Date && b instanceof Date
    ? a.getTime() === b.getTime()
    : (a ?? null) === (b ?? null);

function apply(row: Row, data: Row) {
  for (const [key, value] of Object.entries(data)) {
    if (
      value &&
      typeof value === 'object' &&
      !(value instanceof Date) &&
      !Array.isArray(value)
    ) {
      const change = value as { increment?: number; decrement?: number };
      if (typeof change.increment === 'number')
        row[key] = ((row[key] as number) ?? 0) + change.increment;
      else if (typeof change.decrement === 'number')
        row[key] = ((row[key] as number) ?? 0) - change.decrement;
      else row[key] = value;
    } else if (value !== undefined) row[key] = value;
  }
}

function table(rows: Row[], defaults: () => Row, key: (row: Row) => string) {
  const order = (found: Row[], by?: Record<string, 'asc' | 'desc'>) => {
    if (!by) return found;
    const [field, direction] = Object.entries(by)[0];
    return [...found].sort((a, b) => {
      const x = a[field] as number | Date;
      const y = b[field] as number | Date;
      const d = x < y ? -1 : x > y ? 1 : 0;
      return direction === 'desc' ? -d : d;
    });
  };
  return {
    findMany: jest.fn(
      (
        args: {
          where?: Where;
          orderBy?: Record<string, 'asc' | 'desc'>;
          take?: number;
        } = {},
      ) =>
        Promise.resolve(
          order(
            rows.filter((r) => matches(r, args.where)),
            args.orderBy,
          )
            .slice(0, args.take ?? rows.length)
            .map((r) => ({ ...r })),
        ),
    ),
    findFirst: jest.fn(
      (
        args: { where?: Where; orderBy?: Record<string, 'asc' | 'desc'> } = {},
      ) =>
        Promise.resolve(
          order(
            rows.filter((r) => matches(r, args.where)),
            args.orderBy,
          ).map((r) => ({ ...r }))[0] ?? null,
        ),
    ),
    findUnique: jest.fn((args: { where: Where }) =>
      Promise.resolve(
        rows.filter((r) => matches(r, args.where)).map((r) => ({ ...r }))[0] ??
          null,
      ),
    ),
    count: jest.fn((args: { where?: Where } = {}) =>
      Promise.resolve(rows.filter((r) => matches(r, args.where)).length),
    ),
    create: jest.fn((args: { data: Row }) => {
      const row = { ...defaults(), ...args.data };
      rows.push(row);
      return Promise.resolve({ ...row });
    }),
    createMany: jest.fn((args: { data: Row[]; skipDuplicates?: boolean }) => {
      let count = 0;
      for (const data of args.data) {
        const row = { ...defaults(), ...data };
        if (rows.some((r) => key(r) === key(row))) {
          if (args.skipDuplicates) continue;
          throw Object.assign(new Error('Unique constraint failed'), {
            code: 'P2002',
          });
        }
        rows.push(row);
        count += 1;
      }
      return Promise.resolve({ count });
    }),
    update: jest.fn((args: { where: Where; data: Row }) => {
      const row = rows.find((r) => matches(r, args.where));
      if (!row) throw new Error('Record to update not found.');
      apply(row, args.data);
      return Promise.resolve({ ...row });
    }),
    updateMany: jest.fn((args: { where?: Where; data: Row }) => {
      const found = rows.filter((r) => matches(r, args.where));
      for (const row of found) apply(row, args.data);
      return Promise.resolve({ count: found.length });
    }),
    deleteMany: jest.fn((args: { where?: Where } = {}) => {
      const keep = rows.filter((r) => !matches(r, args.where));
      const count = rows.length - keep.length;
      rows.length = 0;
      rows.push(...keep);
      return Promise.resolve({ count });
    }),
  };
}

export interface RecordingStore {
  prisma: PrismaService;
  recordings: Row[];
  pieces: Row[];
  passages: Row[];
  stills: Row[];
  usage: Row[];
  /** Adds a recording with the columns the worker reads, queued and unclaimed unless `row` says otherwise. */
  add(row?: Row): Row;
}

let next = 0;

export function recordingStore(): RecordingStore {
  const recordings: Row[] = [];
  const pieces: Row[] = [];
  const passages: Row[] = [];
  const stills: Row[] = [];
  const usage: Row[] = [];
  const tables = {
    recording: table(
      recordings,
      () => ({ id: `recording-${(next += 1)}`, created_at: new Date() }),
      (r) => String(r.id),
    ),
    recordingPiece: table(
      pieces,
      () => ({
        status: 'pending',
        attempts: 0,
        error: null,
        stills_done: false,
      }),
      (r) => `${String(r.recording_id)}:${String(r.piece_index)}`,
    ),
    recordingPassage: table(
      passages,
      () => ({}),
      (r) => `${String(r.recording_id)}:${String(r.passage_index)}`,
    ),
    recordingStill: table(
      stills,
      () => ({}),
      (r) => `${String(r.recording_id)}:${String(r.at_ms)}`,
    ),
    planUsage: table(
      usage,
      () => ({ used: 0 }),
      (r) => `${String(r.user_id)}:${String(r.measure)}`,
    ),
    user: {
      findUnique: jest.fn(() =>
        Promise.resolve({
          subscription_tier: 'pro',
          subscription_status: 'active',
          full_name: 'Emmy Noether',
          username: 'noether',
        }),
      ),
    },
    planOverride: { findUnique: jest.fn(() => Promise.resolve(null)) },
  };
  // The plan's count reads its row by a compound key; the table above keys rows by their own columns.
  const planFind = tables.planUsage.findUnique;
  tables.planUsage.findUnique = jest.fn(
    (args: { where: { user_id_measure_period?: Where } & Where }) =>
      planFind({ where: args.where.user_id_measure_period ?? args.where }),
  );
  const prisma = {
    ...tables,
    $transaction: jest.fn((work: (tx: typeof tables) => Promise<unknown>) =>
      work(tables),
    ),
  } as unknown as PrismaService;
  return {
    prisma,
    recordings,
    pieces,
    passages,
    stills,
    usage,
    add(row: Row = {}) {
      const made: Row = {
        id: `recording-${(next += 1)}`,
        chat_id: 'chat-1',
        created_by: 'noether',
        title: 'Seminar',
        kind: 'audio',
        source: 'upload',
        s3_key: 'test/recordings/usr_noether/chat_chat-1/1_recording.webm',
        mime_type: 'audio/webm',
        file_size: 1_000_000,
        duration_ms: 12 * 60_000,
        width: null,
        height: null,
        status: 'queued',
        error: null,
        pieces_total: 0,
        pieces_done: 0,
        attempts: 0,
        claimed_at: null,
        claimed_by: null,
        transcriber: null,
        language: null,
        stills_status: 'none',
        peaks: null,
        usage_measure: 'audio_recordings',
        usage_period: new Date(Date.UTC(2026, 10, 1)),
        usage_amount: 1,
        created_at: new Date(),
        ready_at: null,
        deleted_at: null,
        deleted_by: null,
        ...row,
      };
      recordings.push(made);
      return made;
    },
  };
}
