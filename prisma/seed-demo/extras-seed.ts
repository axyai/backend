/**
 * The turns that need the app's own work first, written through the app's own code: the seminar recording with replies that cite the moments they quote, and a first take of it in the trash (seed-recordings.ts, the test transcriber's script); the tester's connection to the development test source with Euler's Basel paper linked into a chat, read by the app and cited by line, and a question and its reply the tester deleted three days ago (kept for 30 days, then purged); a scan of Riemann's 1859 paper with no text layer, read page by page by the development test extractor (never a provider) and cited by page; and Évariste Galois as a verified student. The chats themselves are the world's (chats/tester.ts). Every id is derived from a stable key, so a second run updates in place.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { ConfigService } from '@nestjs/config';
import type { PrismaClient } from '../../generated/prisma/client';
import { PlanLimitsService } from '../../src/common/plan-limits.service';
import { ConnectionsService } from '../../src/connections/connections.service';
import { LinkedSourcesService } from '../../src/connections/linked-sources.service';
import {
  TEST_CODE,
  TEST_REPOSITORY,
} from '../../src/connections/providers/test-source';
import { WorkspaceQuotaService } from '../../src/modules/collaboration/workspace-quota.service';
import { OpticalClient } from '../../src/modules/pdf/optical-client.service';
import { OpticalReadingService } from '../../src/modules/pdf/optical-reading.service';
import { PdfReadingService } from '../../src/modules/pdf/pdf-reading.service';
import { PDFService } from '../../src/modules/pdf/pdf.service';
import { StorageService } from '../../src/modules/storage/storage.service';
import { PrismaService } from '../../src/prisma/prisma.service';
import { STUDENT_YEAR_MS } from '../../src/students/student-pricing';
import { seedRecording } from '../seed-recordings';
import { baselErrors, sci } from './chats/compute';
import { table } from './chats/kit';
import { DAY, demoId, MINUTE, TESTER_ID } from './model';
import { personByKey, personId } from './people';
import { chatIdOf, type World } from './world';

const SCAN_FILE = join(__dirname, 'riemann-1859-scan.pdf');
const SCAN_NAME = 'Riemann 1859, Ueber die Anzahl der Primzahlen (scan).pdf';

const CHATS = {
  seminar: chatIdOf('seminar'),
  basel: chatIdOf('basel'),
  scan: chatIdOf('riemann-scan'),
};
export const RECORDING_IDS = {
  seminar: demoId('recording:seminar'),
  firstTake: demoId('recording:seminar-first-take'),
};
export const LINKED_SOURCE_ID = demoId('source:basel:linked');
export const TEST_CONNECTION_ID = demoId('connection:tester:test');
export const SCAN_PDF_ID = demoId('pdf:riemann-scan');

function services() {
  const config = new ConfigService();
  const prisma = new PrismaService();
  const storage = new StorageService(config, new WorkspaceQuotaService(prisma));
  const plans = new PlanLimitsService(prisma);
  // The scan is read by the development test extractor: this client is told of no AI service (a ConfigService would fall back to the environment's), so no provider is ever asked from a seed.
  const client = new OpticalClient({
    get: (name: string) => (name === 'NODE_ENV' ? 'development' : undefined),
  } as unknown as ConfigService);
  client.testDelayMs = 0;
  const optical = new OpticalReadingService(prisma, storage, client);
  optical.retryWaits = [0, 0];
  const reading = new PdfReadingService(
    prisma,
    storage,
    plans,
    undefined,
    undefined,
    optical,
  );
  const pdfs = new PDFService(prisma, storage, config, reading);
  const connections = new ConnectionsService(prisma, plans);
  const sources = new LinkedSourcesService(
    prisma,
    plans,
    connections,
    storage,
    pdfs,
  );
  return { prisma, storage, reading, optical, connections, sources };
}

type Services = ReturnType<typeof services>;

const ago = (now: Date, ms: number) => new Date(now.getTime() - ms);

interface Turn {
  key: string;
  by: string;
  question: string;
  reply: string;
  at: Date;
  deleted?: { at: Date; by: string };
}

/** A question and its reply, stored as the stream stores them, with the reply's cited sources. */
async function turn(
  db: PrismaClient,
  chatId: string,
  t: Turn,
  cited: Array<Record<string, unknown>> = [],
) {
  const questionId = demoId(`message:${chatId}:${t.key}:q`);
  const replyId = demoId(`message:${chatId}:${t.key}:a`);
  const deleted = t.deleted
    ? { deleted_at: t.deleted.at, deleted_by: t.deleted.by }
    : { deleted_at: null, deleted_by: null };
  const answered = new Date(t.at.getTime() + 40_000);
  const tokens = {
    prompt_tokens: 2_400 + Math.ceil(t.question.length / 3.6),
    completion_tokens: Math.ceil(t.reply.length / 3.6),
  };
  const rows = [
    {
      id: questionId,
      chat_id: chatId,
      user_id: t.by,
      role: 'user',
      content: t.question,
      parent_message_id: null,
      created_at: t.at,
      updated_at: t.at,
      status: 'complete',
      ...deleted,
    },
    {
      id: replyId,
      chat_id: chatId,
      user_id: t.by,
      role: 'assistant',
      content: t.reply,
      parent_message_id: questionId,
      created_at: answered,
      updated_at: answered,
      status: 'complete',
      model: 'claude-sonnet-5-5',
      provider: 'anthropic',
      key_source: 'platform',
      ...tokens,
      ...deleted,
    },
  ];
  for (const row of rows)
    await db.message.upsert({
      where: { id: row.id },
      update: row,
      create: row,
    });
  await db.messageSource.deleteMany({ where: { message_id: replyId } });
  if (cited.length)
    await db.messageSource.createMany({
      data: cited.map((source, position) => ({
        id: demoId(`source:${replyId}:${position}`),
        message_id: replyId,
        position,
        kind: 'cited',
        label: `Source ${position + 1}`,
        created_at: answered,
        ...source,
      })) as never,
    });
  // The call it cost, as the chat stream records it.
  const usage = {
    user_id: t.by,
    provider: 'anthropic',
    model: 'claude-sonnet-5-5',
    requests: 1,
    input_tokens: tokens.prompt_tokens,
    output_tokens: tokens.completion_tokens,
    duration_ms: 9_000,
    ok: true,
    key_source: 'platform',
    created_at: answered,
  };
  await db.aiUsage.upsert({
    where: { id: demoId(`usage:${replyId}`) },
    update: usage,
    create: { id: demoId(`usage:${replyId}`), ...usage },
  });
}

/* ---------- The seminar recording ---------- */

async function seedRecordings(db: PrismaClient, now: Date) {
  const seminar = await seedRecording(db, {
    id: RECORDING_IDS.seminar,
    chat_id: CHATS.seminar,
    created_by: TESTER_ID,
    title: 'Hilbert basis theorem, seminar',
    created_at: ago(now, 2 * DAY - 5 * MINUTE),
  });
  // A first take, its sound too quiet, moved to the trash three days ago.
  const first = await seedRecording(db, {
    id: RECORDING_IDS.firstTake,
    chat_id: CHATS.seminar,
    created_by: TESTER_ID,
    title: 'Hilbert basis theorem, seminar (first take)',
    created_at: ago(now, 2 * DAY - 2 * MINUTE),
  });
  await db.recording.update({
    where: { id: RECORDING_IDS.firstTake },
    data: {
      deleted_at: ago(now, DAY + 3 * 60 * MINUTE),
      deleted_by: TESTER_ID,
    },
  });
  const said = (start: string) => {
    const segment = seminar.segments.find((s) => s.text.startsWith(start));
    if (!segment) throw new Error(`The scripted lecture has no "${start}".`);
    return {
      recording_id: RECORDING_IDS.seminar,
      start_ms: segment.startMs,
      end_ms: segment.endMs,
      file_name: 'Hilbert basis theorem, seminar',
      snippet: segment.text,
    };
  };
  await turn(
    db,
    CHATS.seminar,
    {
      key: 'noetherian',
      by: TESTER_ID,
      at: ago(now, 2 * DAY - 20 * MINUTE),
      question: 'Where does the proof use that $R$ is Noetherian?',
      reply:
        'Twice.\n\nFirst, the ideals of leading coefficients form an ascending chain $L_0 \\subseteq L_1 \\subseteq L_2 \\subseteq \\cdots$ in $R$, and because $R$ is Noetherian the chain becomes constant from some $N$ on [Source 1].\n\nSecond, each of $L_0, \\dots, L_N$ is finitely generated, which is what lets one choose finitely many polynomials $f_{n,j}$ whose leading coefficients generate them [Source 2].\n\nThe first use is what handles a polynomial of degree $d > N$: its leading coefficient lies in $L_d = L_N$, so it can be written with the generators already chosen [Source 3].',
    },
    [said('Since $R$ is Noetherian'), said('Each of $L_0'), said('If $d > N$')],
  );
  await turn(
    db,
    CHATS.seminar,
    {
      key: 'invariants',
      by: personId('noether'),
      at: ago(now, 2 * DAY - 50 * MINUTE),
      question: 'How does the lecture get from here to invariants?',
      reply:
        "It ends with the corollary and the history: by induction $R[x_1, \\dots, x_n]$ is Noetherian whenever $R$ is, so every ideal of $k[x_1, \\dots, x_n]$ is finitely generated [Source 1], and Hilbert proved the theorem in 1890 on the way to the finite generation of invariants of forms [Source 2].\n\nThe step between them is not in the recording. It is Hilbert's argument: let $I \\subseteq k[V]$ be the ideal generated by the invariants of positive degree. By the basis theorem $I = (f_1, \\dots, f_r)$, and the $f_i$ can be taken to be homogeneous invariants. Suppose there is a Reynolds operator $\\rho \\colon k[V] \\to k[V]^G$, a projection onto the invariants that is $k[V]^G$-linear (there is one for a finite group in characteristic $0$, the average over the group, and for a reductive group in characteristic $0$). A homogeneous invariant $h$ of positive degree lies in $I$, so $h = \\sum_i a_i f_i$ with $a_i$ homogeneous of smaller degree, and applying $\\rho$ gives $h = \\sum_i \\rho(a_i) f_i$ with each $\\rho(a_i)$ an invariant of smaller degree. By induction on the degree, $k[V]^G = k[f_1, \\dots, f_r]$.",
    },
    [said('By induction $R[x_1'), said('Hilbert proved this in 1890')],
  );
  return { stored: seminar.stored && first.stored };
}

/* ---------- A linked repository, cited by line, and a deleted question ---------- */

async function seedLinked(db: PrismaClient, s: Services, now: Date) {
  // The tester's connection to the test source: one they made by hand is used as it is; otherwise one is made through the app's own round trip and given this seed's id.
  let connection = await db.connection.findFirst({
    where: { user_id: TESTER_ID, provider: 'test' },
    select: { id: true },
  });
  if (!connection) {
    const user = {
      id: TESTER_ID,
      email: personByKey.get('razz')!.email,
      session_id: null,
    };
    const { authorize_url } = await s.connections.start(user, 'test', {});
    const state = new URL(authorize_url).searchParams.get('state')!;
    await s.connections.finish(user, 'test', { code: TEST_CODE, state });
    const made = await db.connection.findFirst({
      where: { user_id: TESTER_ID, provider: 'test' },
      select: { id: true },
    });
    if (!made) throw new Error('The test source did not connect.');
    await db.$executeRaw`UPDATE connections SET id = ${TEST_CONNECTION_ID} WHERE id = ${made.id}`;
    connection = { id: TEST_CONNECTION_ID };
  }
  if (
    !(await db.linkedSource.findUnique({
      where: { id: LINKED_SOURCE_ID },
      select: { id: true },
    }))
  ) {
    const made = await s.sources.add(TESTER_ID, {
      chat_id: CHATS.basel,
      provider: 'test',
      kind: 'repository',
      repository: TEST_REPOSITORY,
      branch: 'main',
    });
    await s.sources.settled(made.id);
    await db.$executeRaw`UPDATE linked_sources SET id = ${LINKED_SOURCE_ID} WHERE id = ${made.id}`;
  }
  await db.linkedSource.update({
    where: { id: LINKED_SOURCE_ID },
    data: {
      connection_id: connection.id,
      created_at: ago(now, 4 * DAY - 2 * MINUTE),
    },
  });
  // The lines a reply cites, found in the files as the app read them.
  const passage = async (path: string, phrase: string) => {
    const rows = await db.$queryRaw<
      { file_id: string; line_start: number; line_end: number; text: string }[]
    >`
      SELECT p.file_id, p.line_start, p.line_end, p.text FROM source_passages p JOIN source_files f ON f.id = p.file_id
      WHERE f.source_id = ${LINKED_SOURCE_ID} AND f.current AND f.path = ${path} AND p.text LIKE ${`%${phrase}%`} ORDER BY p.passage_index LIMIT 1`;
    const row = rows[0];
    if (!row)
      throw new Error(`The linked ${path} has no passage with "${phrase}".`);
    return {
      source_file_id: row.file_id,
      line_start: Number(row.line_start),
      line_end: Number(row.line_end),
      file_name: path,
      snippet: row.text.slice(0, 400),
    };
  };
  await turn(
    db,
    CHATS.basel,
    {
      key: 'proof',
      by: TESTER_ID,
      at: ago(now, 4 * DAY - 10 * MINUTE),
      question:
        'How does the proof in the paper get from the product for $\\sin x / x$ to $\\pi^2/6$?',
      reply:
        'By comparing the coefficient of $x^2$ on the two sides.\n\nThe paper writes $\\sin x / x$ as a product over its roots, pairing $\\pm n\\pi$: $$\\frac{\\sin x}{x} = \\prod_{n=1}^{\\infty} \\left(1 - \\frac{x^2}{n^2\\pi^2}\\right)$$ [Source 1].\n\nExpanding the product, the coefficient of $x^2$ is $-\\frac{1}{\\pi^2}\\sum_{n \\ge 1} \\frac{1}{n^2}$, while in the power series it is $-1/3! = -1/6$; setting the two equal gives $\\sum_{n \\ge 1} 1/n^2 = \\pi^2/6$ [Source 1].\n\nThe paper also notes that writing the sine as a product over its roots was not justified in 1735; the Weierstrass factorization theorem justifies it, and Euler gave a rigorous proof in 1741 [Source 2].',
    },
    [
      await passage('sections/proof.tex', 'prod_{n=1}'),
      await passage('sections/proof.tex', 'Weierstrass'),
    ],
  );
  // A question and its reply the tester deleted three days ago: out of every reading of the chat, kept for 30 days so it can be put back, then purged.
  await turn(db, CHATS.basel, {
    key: 'deleted',
    by: TESTER_ID,
    at: ago(now, 3 * DAY + 30 * MINUTE),
    question: 'Does the same argument give $\\sum 1/n^3 = \\pi^3/32$?',
    reply:
      'No. The coefficient comparison gives only the even values $\\zeta(2k)$; $\\sum_{n \\ge 1} 1/n^3 = \\zeta(3) \\approx 1.2020569$, and $\\pi^3/32 \\approx 0.9689$ is the alternating sum $\\sum_{n \\ge 0} (-1)^n/(2n+1)^3$.',
    deleted: { at: ago(now, 3 * DAY), by: TESTER_ID },
  });
  const errors = [10, 100, 1000].map((n) => ({ n, ...baselErrors(n) }));
  await turn(
    db,
    CHATS.basel,
    {
      key: 'accelerated',
      by: TESTER_ID,
      at: ago(now, 3 * DAY - 2 * 60 * MINUTE),
      question:
        'The script’s `accelerated` says it leaves an error of order $1/N^2$. Is that right?',
      reply: `It is better than that. The function adds to the partial sum the midpoint of the integral-test bounds $\\frac{1}{N+1} < \\sum_{n > N} \\frac{1}{n^2} < \\frac{1}{N}$ [Source 1]. By the Euler–Maclaurin formula the tail is

$$\\sum_{n > N} \\frac{1}{n^2} = \\frac{1}{N} - \\frac{1}{2N^2} + \\frac{1}{6N^3} - \\cdots,$$

while the midpoint is $\\frac12\\big(\\frac{1}{N+1} + \\frac{1}{N}\\big) = \\frac{1}{N} - \\frac{1}{2N^2} + \\frac{1}{2N^3} - \\cdots$. The first two terms agree, so the accelerated sum overshoots by $\\frac{1}{3N^3} + O(N^{-4})$: the error is of order $1/N^3$, and the docstring's $1/N^2$ is true but loose. Running the script shows it:

${table({
  caption: 'Errors against π²/6 after N terms',
  columns: ['N', 'Partial sum', 'Accelerated', '1/(3N³)'],
  rows: errors.map((e) => [
    e.n,
    e.plain.toExponential(3),
    e.accelerated.toExponential(3),
    (1 / (3 * e.n ** 3)).toExponential(3),
  ]),
})}

At $N = 1000$ the accelerated sum is within $${sci(errors[2].accelerated, 3)}$ of $\\pi^2/6$, where the plain partial sum is off by about $10^{-3}$.`,
    },
    [await passage('code/partial_sums.py', 'def accelerated')],
  );
}

/* ---------- A scanned paper, read by the test extractor ---------- */

async function seedScan(
  db: PrismaClient,
  s: Services,
  now: Date,
  log: (line: string) => void,
) {
  let pdf = await db.pDF.findUnique({
    where: { id: SCAN_PDF_ID },
    select: { id: true, text_status: true },
  });
  if (!pdf) {
    const bytes = readFileSync(SCAN_FILE);
    const s3_key = `${s.storage.getEnv()}/pdfs/usr_${TESTER_ID}/chat_${CHATS.scan}/seed_riemann-1859-scan.pdf`;
    await s.storage.uploadFile(s3_key, bytes, 'application/pdf');
    await db.pDF.create({
      data: {
        id: SCAN_PDF_ID,
        chat_id: CHATS.scan,
        file_name: SCAN_NAME,
        file_size: bytes.length,
        s3_url: s.storage.publicUrl(s3_key),
        s3_key,
        source_type: 'upload',
        uploaded_by: TESTER_ID,
        uploaded_at: ago(now, 6 * DAY - 2 * MINUTE),
      },
    });
    // The app's own read: no text layer, so the optical read, page by page.
    s.reading.schedule(SCAN_PDF_ID, { force: true, bytes });
    await s.reading.settled(SCAN_PDF_ID);
    await s.optical.settled(SCAN_PDF_ID);
    pdf = await db.pDF.findUnique({
      where: { id: SCAN_PDF_ID },
      select: { id: true, text_status: true },
    });
    log(`    the scan: text ${pdf?.text_status}`);
  }
  if (pdf?.text_status !== 'ready') {
    log('    the scan is not read, so the reply citing it is left out');
    return;
  }
  const page = await db.pdfPage.findUnique({
    where: { pdf_id_page_number: { pdf_id: SCAN_PDF_ID, page_number: 2 } },
    select: { text: true },
  });
  const phrase = 'it is very probable that all zeros';
  const at = page?.text.indexOf('He remarks that') ?? -1;
  const end =
    page && at >= 0 ? page.text.indexOf('aside.', at) + 'aside.'.length : -1;
  if (!page || at < 0 || end <= at || !page.text.includes(phrase))
    throw new Error(
      'The scan’s second page does not say what the reply cites.',
    );
  await turn(
    db,
    CHATS.scan,
    {
      key: 'hypothesis',
      by: TESTER_ID,
      at: ago(now, 6 * DAY - 15 * MINUTE),
      question:
        'Where in the paper does Riemann state what is now the Riemann hypothesis?',
      reply:
        'On the second page, right after estimating how many zeros $\\xi$ has: he remarks that it is very probable that all zeros of $\\xi(t)$ are real, which, with $s = \\tfrac{1}{2} + it$, says that every nontrivial zero of $\\zeta(s)$ has real part $\\tfrac{1}{2}$. He says he set the proof aside after a few attempts [Source 1].',
    },
    [
      {
        pdf_id: SCAN_PDF_ID,
        page: 2,
        start: at,
        end,
        file_name: SCAN_NAME,
        snippet: page.text.slice(at, end),
      },
    ],
  );
}

/* ---------- A verified student ---------- */

async function seedStudent(db: PrismaClient, now: Date) {
  const verified = ago(now, 52 * DAY);
  const data = {
    user_id: personId('galois'),
    status: 'verified',
    provider: 'test',
    provider_ref: 'test-seed-galois',
    started_at: new Date(verified.getTime() - 10 * MINUTE),
    verified_at: verified,
    expires_at: new Date(verified.getTime() + STUDENT_YEAR_MS),
    notice_sent_at: null,
    discount_applied_at: ago(now, 50 * DAY),
    discount_ended_at: null,
  };
  await db.studentVerification.upsert({
    where: { user_id: data.user_id },
    update: data,
    create: { id: demoId('student:galois'), ...data },
  });
}

export async function seedExtras(
  db: PrismaClient,
  world: World,
  log: (line: string) => void,
) {
  const s = services();
  try {
    const { stored } = await seedRecordings(db, world.now);
    log(
      `    the seminar recording and its first take${stored ? '' : ' (no bucket: their audio is not stored)'}`,
    );
    await seedLinked(db, s, world.now);
    log('    the test source, linked and cited by line');
    await seedScan(db, s, world.now, log);
    await seedStudent(db, world.now);
  } finally {
    await s.prisma.$disconnect();
  }
}

/** The stored files of the recordings and the scan, which `--reset` removes before their rows go with their chats. */
export async function removeExtraFiles(db: PrismaClient): Promise<number> {
  const keys = [
    ...(
      await db.pDF.findMany({
        where: { id: SCAN_PDF_ID },
        select: { s3_key: true },
      })
    ).map((r) => r.s3_key),
    ...(
      await db.recording.findMany({
        where: { id: { in: Object.values(RECORDING_IDS) } },
        select: { s3_key: true },
      })
    ).map((r) => r.s3_key),
  ].filter(Boolean);
  if (!keys.length) return 0;
  const s = services();
  try {
    for (const key of keys)
      await s.storage.deleteFile(key).catch(() => undefined);
  } finally {
    await s.prisma.$disconnect();
  }
  return keys.length;
}
