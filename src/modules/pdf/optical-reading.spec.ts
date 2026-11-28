import { readFileSync } from 'fs';
import { join } from 'path';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { createHash } from 'crypto';
import { PdfReadingService } from './pdf-reading.service';
import {
  OPTICAL_FAILURES,
  OPTICAL_LEASE_MS,
  OpticalReadingService,
} from './optical-reading.service';
import {
  OpticalClient,
  OpticalError,
  PAGES_PATH,
  type OpticalPages,
} from './optical-client.service';
import { lettersIn, opticalText, pageRuns } from './optical-text';
import { TEST_EXTRACTOR, testPages } from './test-extractor';
import type { StorageService } from '../storage/storage.service';
import type { PrismaService } from '../../prisma/prisma.service';
import type { LiveEvents } from '../../yjs/live-events.service';
import type { PlanLimitsService } from '../../common/plan-limits.service';

type Row = Record<string, unknown>;
type Where = Record<string, unknown>;

/** Whether a row matches a Prisma `where` of the shapes the readers use. */
function matches(row: Row, where: Where = {}): boolean {
  return Object.entries(where).every(([field, want]) => {
    if (field === 'OR') return (want as Where[]).some((w) => matches(row, w));
    if (field === 'NOT') return !matches(row, want as Where);
    const have = row[field] ?? null;
    if (want instanceof Date)
      return have instanceof Date && have.getTime() === want.getTime();
    if (want && typeof want === 'object') {
      const rule = want as {
        lt?: Date | number;
        lte?: number;
        gt?: number;
        not?: unknown;
      };
      if ('not' in rule) return have !== (rule.not ?? null);
      if (rule.lt !== undefined)
        return have !== null && (have as Date | number) < rule.lt;
      if (rule.lte !== undefined) return (have as number) <= rule.lte;
      if (rule.gt !== undefined) return (have as number) > rule.gt;
      return true;
    }
    return have === (want ?? null);
  });
}

/** The three tables a read writes, in memory, with the conditional updates the leases depend on. */
function database() {
  const pdfs: Row[] = [];
  const pages: Row[] = [];
  const chunks: Row[] = [];
  const apply = (row: Row, data: Row) => {
    for (const [field, value] of Object.entries(data))
      row[field] =
        value && typeof value === 'object' && 'increment' in value
          ? ((row[field] as number) ?? 0) +
            (value as { increment: number }).increment
          : value;
  };
  const table = (rows: Row[], key: (row: Row) => string) => ({
    findUnique: (args: { where: Where }) =>
      Promise.resolve(rows.find((r) => matches(r, args.where)) ?? null),
    findFirst: (args: { where: Where }) =>
      Promise.resolve(rows.find((r) => matches(r, args.where)) ?? null),
    findMany: (args: { where?: Where; take?: number } = {}) =>
      Promise.resolve(
        rows
          .filter((r) => matches(r, args.where))
          .sort((a, b) => (key(a) < key(b) ? -1 : 1))
          .slice(0, args.take ?? rows.length)
          .map((r) => ({ ...r })),
      ),
    count: (args: { where?: Where } = {}) =>
      Promise.resolve(rows.filter((r) => matches(r, args.where)).length),
    update: (args: { where: Where; data: Row }) => {
      const row = rows.find((r) => matches(r, args.where));
      if (row) apply(row, args.data);
      return Promise.resolve(row ?? null);
    },
    updateMany: (args: { where: Where; data: Row }) => {
      const hit = rows.filter((r) => matches(r, args.where));
      for (const row of hit) apply(row, args.data);
      return Promise.resolve({ count: hit.length });
    },
    deleteMany: (args: { where?: Where } = {}) => {
      const hit = rows.filter((r) => matches(r, args.where));
      for (const row of hit) rows.splice(rows.indexOf(row), 1);
      return Promise.resolve({ count: hit.length });
    },
    createMany: (args: { data: Row[]; skipDuplicates?: boolean }) => {
      let count = 0;
      for (const row of args.data) {
        if (rows.some((r) => key(r) === key(row))) {
          if (!args.skipDuplicates) return Promise.reject(new Error('P2002'));
          continue;
        }
        rows.push({ ...row });
        count += 1;
      }
      return Promise.resolve({ count });
    },
  });
  const pad = (n: unknown) => String(n).padStart(6, '0');
  const db = {
    pDF: table(pdfs, (r) => String(r.id)),
    pdfPage: table(pages, (r) => `${String(r.pdf_id)}:${pad(r.page_number)}`),
    pdfChunk: table(chunks, (r) => `${String(r.pdf_id)}:${pad(r.chunk_index)}`),
    $transaction: (fn: (tx: unknown) => Promise<unknown>) => fn(db),
  };
  return { prisma: db as unknown as PrismaService, pdfs, pages, chunks };
}

const paper = (over: Row = {}): Row => ({
  id: 'scan',
  chat_id: 'chat',
  uploaded_by: 'person',
  s3_key: 'development/pdfs/usr_person/chat_chat/scan.pdf',
  file_size: 2_000,
  uploaded_at: new Date('2026-11-01T09:00:00Z'),
  text_status: 'pending',
  text_error: null,
  text_attempts: 0,
  text_started_at: null,
  text_source: 'layer',
  optical_total: 0,
  optical_done: 0,
  optical_claimed_at: null,
  optical_claimed_by: null,
  text_reader: null,
  total_pages: null,
  pages_read: null,
  text_notice: null,
  deleted_at: null,
  ...over,
});

const storage = {
  downloadFile: jest
    .fn()
    .mockImplementation(() =>
      Promise.resolve(
        readFileSync(join(__dirname, 'fixtures', 'no-text-layer.pdf')),
      ),
    ),
  generatePresignedViewUrl: jest
    .fn()
    .mockResolvedValue(
      'https://bucket.example/scan.pdf?X-Amz-Signature=s3cr3t',
    ),
} as unknown as StorageService;

/** An extraction client that answers the scripted pages and records what it was asked for; `fail` makes chosen requests fail. */
function client(
  fail: (first: number, call: number) => OpticalError | null = () => null,
) {
  const asked: Array<[number, number]> = [];
  const read = jest.fn(
    async (
      url: () => Promise<string>,
      first: number,
      last: number,
    ): Promise<OpticalPages> => {
      await url();
      asked.push([first, last]);
      const failure = fail(first, asked.length);
      if (failure) throw failure;
      return {
        pages: testPages(first, last, false),
        totalPages: null,
        reader: TEST_EXTRACTOR,
      };
    },
  );
  return { asked, client: { read } as unknown as OpticalClient };
}

function liveLog() {
  const events: Array<{ change: string } & Row> = [];
  const live = {
    paper: (
      _chat: string,
      _pdf: string,
      change: string,
      _by: null,
      extra: Row,
    ) => events.push({ change, ...extra }),
  } as unknown as LiveEvents;
  return { events, live };
}

const limits = (pages: number, ceiling = false) =>
  ({
    readingLimits: () =>
      Promise.resolve({
        plan: 'Free',
        pages: { limit: pages, ceiling },
        bytes: { limit: 10 * 1024 * 1024, ceiling: false },
      }),
  }) as unknown as PlanLimitsService;

describe("a scanned page's words as they are stored", () => {
  it('writes inline and display mathematics between dollar signs and leaves the TeX as it was read', () => {
    expect(
      opticalText(
        'Let \\( R \\) be Noetherian. Then \\[ R[x] \\] is Noetherian, and $k$ is a field.',
      ),
    ).toBe(
      'Let $R$ be Noetherian. Then $$R[x]$$ is Noetherian, and $k$ is a field.',
    );
    expect(opticalText('\\[\n\\sum_{n \\ge 1} n^{-s}\n\\]')).toBe(
      '$$\\sum_{n \\ge 1} n^{-s}$$',
    );
  });

  it("keeps a figure's caption, drops its place holder, and removes what Postgres refuses", () => {
    expect(
      opticalText(
        'Before.\n\n![The zeros on the critical line](page3_10_20_300_200.png)\n\nAfter\u0000.\n\n\n\n![](page3_1_2_3_4.png)',
      ),
    ).toBe('Before.\n\nFigure: The zeros on the critical line\n\nAfter.');
  });

  it('counts letters and digits, so a scan of blank pages is told from one that was read', () => {
    expect(lettersIn([{ text: '  \n ' }, { text: '--- $$' }])).toBe(0);
    expect(lettersIn([{ text: 'Satz 1.' }])).toBe(5);
  });

  it('asks for the pages still missing, a few at a time, and never for one already stored', () => {
    expect(pageRuns(10, [])).toEqual([
      { first: 1, last: 4 },
      { first: 5, last: 8 },
      { first: 9, last: 10 },
    ]);
    expect(pageRuns(10, [1, 2, 3, 4, 7])).toEqual([
      { first: 5, last: 6 },
      { first: 8, last: 10 },
    ]);
    expect(pageRuns(3, [1, 2, 3])).toEqual([]);
  });
});

describe('the test extractor', () => {
  it('says on every page that its words are scripted, and writes mathematics as the service does', () => {
    const pages = testPages(1, 3, false);
    expect(pages.map((p) => p.page)).toEqual([1, 2, 3]);
    for (const page of pages) {
      expect(page.text).toContain(`Test extraction of page ${page.page}`);
      expect(page.text).toContain('\\(');
    }
    expect(pages[0].text).not.toBe(pages[1].text.replace('page 2', 'page 1'));
  });

  it('does not exist in production', () => {
    expect(() => testPages(1, 1, true)).toThrow(
      'The test extractor does not exist in production.',
    );
  });
});

describe('reading a scanned PDF', () => {
  function setup(
    options: {
      pages?: number;
      fail?: (first: number, call: number) => OpticalError | null;
      row?: Row;
    } = {},
  ) {
    const store = database();
    store.pdfs.push(paper(options.row));
    const { events, live } = liveLog();
    const extraction = client(options.fail);
    const optical = new OpticalReadingService(
      store.prisma,
      storage,
      extraction.client,
      live,
    );
    const reading = new PdfReadingService(
      store.prisma,
      storage,
      limits(options.pages ?? 50),
      live,
      undefined,
      optical,
    );
    return { ...store, events, optical, reading, asked: extraction.asked };
  }

  it('hands a PDF with no text layer to the optical read instead of failing it, and stores its pages and passages like any PDF', async () => {
    const t = setup();
    t.reading.schedule('scan');
    await t.reading.settled('scan');
    await t.optical.settled('scan');
    const pdf = t.pdfs[0];
    expect(pdf).toMatchObject({
      text_status: 'ready',
      text_source: 'optical',
      text_error: null,
      text_reader: 'test',
      optical_claimed_by: null,
    });
    expect(pdf.optical_done).toBe(pdf.optical_total);
    expect(t.pages).toHaveLength(pdf.total_pages as number);
    // Mathematics is stored as TeX between dollar signs, never as the service's own delimiters.
    const first = String(t.pages[0].text);
    expect(first).toContain('$\\zeta(s)$');
    expect(first).not.toContain('\\(');
    // Passages point into the stored page text, as for a PDF with a text layer.
    expect(t.chunks.length).toBeGreaterThan(0);
    for (const chunk of t.chunks) {
      const page = t.pages.find((p) => p.page_number === chunk.page_number)!;
      expect(
        String(page.text).slice(chunk.start as number, chunk.end as number),
      ).toBe(chunk.text);
    }
    expect(t.events.map((e) => e.change)).toEqual([
      'progress',
      'progress',
      'ready',
    ]);
    expect(t.events.at(-1)).toMatchObject({
      text_status: 'ready',
      text_source: 'optical',
    });
  });

  it("reads as many pages as the uploader's plan reads of any PDF, and says so", async () => {
    const t = setup();
    await t.optical.begin(
      { id: 'scan', chat_id: 'chat' },
      {
        totalPages: 120,
        pages: 50,
        pagesRead: 50,
        notice: 'This PDF has 120 pages, and the Free plan reads up to 50.',
      },
    );
    await t.optical.settled('scan');
    expect(t.pages).toHaveLength(50);
    expect(t.asked.at(-1)).toEqual([49, 50]);
    expect(t.pdfs[0]).toMatchObject({
      text_status: 'ready',
      total_pages: 120,
      pages_read: 50,
      optical_done: 50,
      text_notice: 'This PDF has 120 pages, and the Free plan reads up to 50.',
    });
    // Progress after every request, counted in pages.
    const progress = t.events.filter((e) => e.optical_done !== undefined);
    expect(progress.map((e) => e.optical_done)).toEqual([
      4, 8, 12, 16, 20, 24, 28, 32, 36, 40, 44, 48, 50,
    ]);
  });

  it('takes the page limit from the plan when the reading service hands over', async () => {
    const t = setup({ pages: 1 });
    t.reading.schedule('scan');
    await t.reading.settled('scan');
    await t.optical.settled('scan');
    const total = t.pdfs[0].total_pages as number;
    expect(t.pdfs[0].optical_total).toBe(Math.min(1, total));
    expect(t.pages).toHaveLength(1);
  });

  it('keeps what was read when a request fails, says why in one sentence, and Retry goes on from the first page not stored', async () => {
    let down = true;
    const t = setup({
      fail: (first) =>
        down && first === 5 ? new OpticalError('failed') : null,
    });
    const read = { totalPages: 10, pages: 10, pagesRead: null, notice: null };
    await t.optical.begin({ id: 'scan', chat_id: 'chat' }, read);
    await t.optical.settled('scan');
    expect(t.pdfs[0]).toMatchObject({
      text_status: 'failed',
      text_error: OPTICAL_FAILURES.failed,
      optical_done: 4,
    });
    expect(t.pages).toHaveLength(4);
    // The second run of pages was tried three times before it was given up.
    expect(t.asked).toEqual([
      [1, 4],
      [5, 8],
      [5, 8],
      [5, 8],
    ]);
    t.asked.length = 0;
    down = false;
    await t.optical.begin({ id: 'scan', chat_id: 'chat' }, read);
    await t.optical.settled('scan');
    expect(t.asked).toEqual([
      [5, 8],
      [9, 10],
    ]);
    expect(t.pdfs[0]).toMatchObject({ text_status: 'ready', optical_done: 10 });
    expect(t.pages).toHaveLength(10);
  });

  it('does not try again a file the service cannot open', async () => {
    const t = setup({ fail: () => new OpticalError('unreadable') });
    await t.optical.begin(
      { id: 'scan', chat_id: 'chat' },
      { totalPages: 3, pages: 3, pagesRead: null, notice: null },
    );
    await t.optical.settled('scan');
    expect(t.asked).toHaveLength(1);
    expect(t.pdfs[0].text_error).toBe(OPTICAL_FAILURES.unreadable);
    expect(t.events.at(-1)).toMatchObject({ change: 'read-failed' });
  });

  it('says reading scans is unavailable when the service cannot be asked, as in production without one', async () => {
    const t = setup({ fail: () => new OpticalError('unavailable') });
    await t.optical.begin(
      { id: 'scan', chat_id: 'chat' },
      { totalPages: 2, pages: 2, pagesRead: null, notice: null },
    );
    await t.optical.settled('scan');
    expect(t.pdfs[0]).toMatchObject({
      text_status: 'failed',
      text_error: OPTICAL_FAILURES.unavailable,
    });
  });

  it('fails a scan nothing could be read from', async () => {
    const store = database();
    store.pdfs.push(paper());
    const blank = {
      read: (_url: unknown, first: number, last: number) =>
        Promise.resolve({
          pages: Array.from({ length: last - first + 1 }, (_x, i) => ({
            page: first + i,
            text: ' ',
          })),
          totalPages: 2,
          reader: 'service',
        }),
    } as unknown as OpticalClient;
    const optical = new OpticalReadingService(store.prisma, storage, blank);
    await optical.begin(
      { id: 'scan', chat_id: 'chat' },
      { totalPages: 2, pages: 2, pagesRead: null, notice: null },
    );
    await optical.settled('scan');
    expect(store.pdfs[0].text_error).toBe(OPTICAL_FAILURES.empty);
    expect(store.chunks).toHaveLength(0);
  });

  it('is held by one copy at a time, and another copy goes on from the stored pages once the lease is stale', async () => {
    const store = database();
    store.pdfs.push(
      paper({
        text_source: 'optical',
        optical_total: 8,
        total_pages: 8,
        optical_claimed_at: new Date('2026-11-01T10:00:00Z'),
        optical_claimed_by: 'a copy that stopped',
      }),
    );
    for (const page of testPages(1, 4, false))
      store.pages.push({
        pdf_id: 'scan',
        page_number: page.page,
        text: opticalText(page.text),
      });
    const extraction = client();
    const other = new OpticalReadingService(
      store.prisma,
      storage,
      extraction.client,
    );
    // While the first copy's lease is fresh, nothing is taken.
    other.now = () => new Date('2026-11-01T10:01:00Z');
    expect(await other.sweep()).toBe(0);
    other.schedule('scan');
    await other.settled('scan');
    expect(extraction.asked).toEqual([]);
    // Once it is stale, the other copy takes the scan and reads only what is missing.
    other.now = () =>
      new Date(Date.parse('2026-11-01T10:00:00Z') + OPTICAL_LEASE_MS + 1_000);
    expect(await other.sweep()).toBe(1);
    await other.settled('scan');
    expect(extraction.asked).toEqual([[5, 8]]);
    expect(store.pages).toHaveLength(8);
    expect(store.pdfs[0]).toMatchObject({
      text_status: 'ready',
      optical_done: 8,
      optical_claimed_by: null,
    });
  });

  it('stores each page once even when two copies both read it', async () => {
    const t = setup();
    t.pages.push({
      pdf_id: 'scan',
      page_number: 2,
      text: 'kept as first stored',
    });
    await t.optical.begin(
      { id: 'scan', chat_id: 'chat' },
      { totalPages: 4, pages: 4, pagesRead: null, notice: null },
    );
    await t.optical.settled('scan');
    expect(t.pages.filter((p) => p.page_number === 2)).toHaveLength(1);
    expect(t.pages).toHaveLength(4);
  });

  it('leaves a paper in the trash alone, and a paper the reading service is checking', async () => {
    const t = setup({
      row: {
        text_source: 'optical',
        optical_total: 4,
        deleted_at: new Date('2026-11-01T11:00:00Z'),
      },
    });
    expect(await t.optical.sweep()).toBe(0);
    t.optical.schedule('scan');
    await t.optical.settled('scan');
    expect(t.asked).toEqual([]);
    // Restored: listing the chat's papers starts it again.
    t.pdfs[0].deleted_at = null;
    t.optical.resumeIfLost([
      {
        id: 'scan',
        text_status: 'pending',
        text_source: 'optical',
        optical_claimed_at: null,
      },
    ]);
    await t.optical.settled('scan');
    expect(t.pdfs[0].text_status).toBe('ready');
  });

  it('reads nothing again when a scan that was read is read again (POST /pdfs/:id/text), and reads only the pages a larger plan adds', async () => {
    const t = setup({ pages: 1 });
    t.reading.schedule('scan');
    await t.reading.settled('scan');
    await t.optical.settled('scan');
    expect(t.pdfs[0].text_status).toBe('ready');
    expect(t.asked).toEqual([[1, 1]]);
    // Read again many times over (more than a read's tries): no request is made, and the paper is ready again with the same pages.
    for (let i = 0; i < 15; i++) {
      t.reading.schedule('scan', { force: true });
      await t.reading.settled('scan');
      await t.optical.settled('scan');
    }
    expect(t.asked).toEqual([[1, 1]]);
    expect(t.pdfs[0]).toMatchObject({
      text_status: 'ready',
      text_source: 'optical',
    });
    // An upgrade that reads more pages reads only the page it adds.
    const wider = new PdfReadingService(
      t.prisma,
      storage,
      limits(50),
      undefined,
      undefined,
      t.optical,
    );
    wider.schedule('scan', { force: true });
    await wider.settled('scan');
    await t.optical.settled('scan');
    expect(t.asked).toEqual([
      [1, 1],
      [2, 2],
    ]);
    expect(t.pages).toHaveLength(2);
    expect(t.pdfs[0]).toMatchObject({ text_status: 'ready', optical_done: 2 });
    // Seventeen reads, each in a process of its own.
  }, 30_000);

  it('is never claimed by the text-layer reader while the optical read holds it', async () => {
    const t = setup({ row: { text_source: 'optical', optical_total: 4 } });
    t.reading.resumeIfLost([
      {
        id: 'scan',
        text_status: 'pending',
        text_started_at: null,
        text_source: 'optical',
        optical_claimed_at: null,
      },
    ]);
    await t.reading.settled('scan');
    await t.optical.settled('scan');
    // The optical worker read it; the stored file was never opened for a text layer.
    expect(t.asked).toEqual([[1, 4]]);
    expect(t.pdfs[0].text_source).toBe('optical');
  });
});

describe('asking the AI service for scanned pages', () => {
  const env = (values: Record<string, string>) =>
    new OpticalClient(new ConfigService(values));
  const url = () =>
    Promise.resolve('https://bucket.example/scan.pdf?X-Amz-Signature=s3cr3t');

  afterEach(() => jest.restoreAllMocks());

  it('uses the test extractor outside production when there is no service to ask, and says so', async () => {
    const post = jest.spyOn(axios, 'post');
    const answer = await env({ NODE_ENV: 'development' }).read(url, 1, 2);
    expect(answer.reader).toBe('test');
    expect(answer.pages.map((p) => p.page)).toEqual([1, 2]);
    expect(post).not.toHaveBeenCalled();
  });

  it('never reaches the test extractor in production', async () => {
    await expect(
      env({ NODE_ENV: 'production' }).read(url, 1, 2),
    ).rejects.toMatchObject({ failure: 'unavailable' });
    jest.spyOn(axios, 'post').mockRejectedValue(
      Object.assign(new Error('503'), {
        isAxiosError: true,
        response: { status: 503, data: { code: 'extraction_unconfigured' } },
      }),
    );
    await expect(
      env({ NODE_ENV: 'production', INTERNAL_API_SECRET: 'k' }).read(url, 1, 2),
    ).rejects.toMatchObject({
      failure: 'unavailable',
      code: 'extraction_unconfigured',
    });
  });

  it('falls back to the test extractor in development when the service has no extraction key', async () => {
    jest.spyOn(axios, 'post').mockRejectedValue(
      Object.assign(new Error('503'), {
        isAxiosError: true,
        response: { status: 503, data: { code: 'extraction_unconfigured' } },
      }),
    );
    const answer = await env({
      NODE_ENV: 'development',
      INTERNAL_API_SECRET: 'k',
      PYTHON_SERVER_URL: 'http://localhost:8000',
    }).read(url, 3, 3);
    expect(answer.reader).toBe('test');
  });

  it('signs the request, sends the address and the range, and keeps only the pages it asked for', async () => {
    const post = jest.spyOn(axios, 'post').mockResolvedValue({
      data: {
        total_pages: 9,
        model: 'olmocr',
        pages: [
          { page: 3, text: 'three' },
          { page: 4, text: 'four' },
          { page: 40, text: 'not asked for' },
          { page: 'x', text: 'not a page' },
        ],
      },
    });
    const answer = await env({
      NODE_ENV: 'production',
      INTERNAL_API_SECRET: 'k',
      DOMAIN_NAME: 'axya.org',
    }).read(url, 3, 4);
    expect(answer).toEqual({
      pages: [
        { page: 3, text: 'three' },
        { page: 4, text: 'four' },
      ],
      totalPages: 9,
      reader: 'service',
    });
    const [address, body, options] = post.mock.calls[0] as [
      string,
      string,
      { headers: Record<string, string> },
    ];
    expect(address.endsWith(PAGES_PATH)).toBe(true);
    // Sent as the exact string signed, with its hash in the signature.
    expect(JSON.parse(body)).toEqual({ url: await url(), first: 3, last: 4 });
    expect(options.headers['X-Internal-Body-SHA256']).toBe(
      createHash('sha256').update(body).digest('hex'),
    );
    expect(options.headers['X-Internal-Signature']).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each([
    [400, 'unreadable'],
    [413, 'unreadable'],
    [429, 'busy'],
    [500, 'failed'],
  ])('reads status %i as %s', async (status, failure) => {
    jest.spyOn(axios, 'post').mockRejectedValue(
      Object.assign(new Error('refused'), {
        isAxiosError: true,
        response: { status, data: {} },
      }),
    );
    await expect(
      env({ NODE_ENV: 'production', INTERNAL_API_SECRET: 'k' }).read(url, 1, 1),
    ).rejects.toMatchObject({ failure });
  });
});
