/**
 * Brings the demonstration papers in from arXiv through the app's own code (ArxivService.fetchArxivPDF, the service behind POST /arxiv/fetch, with the same storage and reading services the server uses), one at a time and several seconds apart, waits for the server's reader to read each one, and gives each PDF row this seed's fixed id (foreign keys cascade). A paper already present is not fetched again. Then it writes the replies that cite the papers, with their sources found by the app's own retrieval, the passages people quoted with their questions, and highlights and comments placed on the words they mark.
 */
import { ConfigService } from '@nestjs/config';
import type { PrismaClient } from '../../generated/prisma/client';
import { quoteRows, citedRows } from '../../src/ai/sources';
import { retrieveSources } from '../../src/ai/retrieval-store';
import type { OfferedSource } from '../../src/ai/retrieval';
import { PlanLimitsService } from '../../src/common/plan-limits.service';
import { ArxivService } from '../../src/modules/arxiv/arxiv.service';
import { WorkspaceQuotaService } from '../../src/modules/collaboration/workspace-quota.service';
import { PdfReadingService } from '../../src/modules/pdf/pdf-reading.service';
import { PDFService } from '../../src/modules/pdf/pdf.service';
import { StorageService } from '../../src/modules/storage/storage.service';
import { PrismaService } from '../../src/prisma/prisma.service';
import { upsert, type Row } from './db';
import { CHATS } from './content';
import { DAY, demoId, MINUTE } from './model';
import { HIGHLIGHTS, PAPERS, paperByKey, type DemoPaper } from './papers';
import { personId } from './people';
import type { World } from './world';

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Seconds between two fetches from arXiv. */
const POLITE_MS = 6_000;

export const pdfIdOf = (paper: DemoPaper) =>
  demoId(`pdf:${paper.chat}:${paper.key}`);

function services() {
  const config = new ConfigService();
  const prisma = new PrismaService();
  const storage = new StorageService(config, new WorkspaceQuotaService(prisma));
  const reading = new PdfReadingService(
    prisma,
    storage,
    new PlanLimitsService(prisma),
  );
  const pdfs = new PDFService(prisma, storage, config, reading);
  const arxiv = new ArxivService(pdfs, storage);
  return { prisma, storage, reading, arxiv };
}

/** Fetches each paper not yet present, waits until its text is read, and gives the row its fixed id. Returns the papers that are ready. */
async function bringIn(
  db: PrismaClient,
  log: (line: string) => void,
  s: ReturnType<typeof services>,
) {
  const ready: DemoPaper[] = [];
  let fetched = 0;
  for (const paper of PAPERS) {
    const id = pdfIdOf(paper);
    const chatId = demoId(`chat:${paper.chat}`);
    let row = await db.pDF.findUnique({
      where: { id },
      select: { id: true, text_status: true },
    });
    if (!row) {
      if (fetched > 0) await pause(POLITE_MS);
      fetched++;
      try {
        const made = await s.arxiv.fetchArxivPDF({
          arxivId: paper.arxiv,
          chatId,
          userId: personId(paper.by),
        });
        await s.reading.settled(made.id);
        // The read runs in this process; wait for it, then give the row (and its pages and passages, by cascade) the seed's id.
        for (let i = 0; i < 180; i++) {
          const state = await db.pDF.findUnique({
            where: { id: made.id },
            select: { text_status: true },
          });
          if (state?.text_status !== 'pending') break;
          await pause(2_000);
        }
        await db.$executeRaw`UPDATE pdfs SET id = ${id} WHERE id = ${made.id}`;
        row = await db.pDF.findUnique({
          where: { id },
          select: { id: true, text_status: true },
        });
        log(`    ${paper.arxiv}: fetched, text ${row?.text_status}`);
      } catch (error) {
        log(
          `    ${paper.arxiv}: skipped (${error instanceof Error ? error.message : 'failed'})`,
        );
        continue;
      }
    }
    if (row?.text_status === 'ready') ready.push(paper);
    else
      log(
        `    ${paper.arxiv}: its text is ${row?.text_status}, so replies citing it are left out`,
      );
  }
  // The papers' times and trash state, set again on each run like everything else.
  for (const paper of ready) {
    const chat = CHATS.find((c) => c.key === paper.chat)!;
    const added = new Date(Date.now() - chat.day * DAY - 20 * MINUTE);
    await db.pDF.update({
      where: { id: pdfIdOf(paper) },
      data: {
        uploaded_at: added,
        deleted_at: paper.trashed
          ? new Date(Date.now() - paper.trashed * DAY)
          : null,
        deleted_by: paper.trashed ? personId(paper.by) : null,
        is_active: !paper.trashed,
      },
    });
  }
  return ready;
}

const flat = (text: string) => text.replace(/\s+/g, ' ').trim().toLowerCase();

/** The passage of the chat's papers that contains the phrase, as an offered source, for a citation retrieval did not offer. */
async function passageWith(
  db: PrismaClient,
  pdfIds: string[],
  phrase: string,
  label: string,
): Promise<OfferedSource | null> {
  const pattern = `%${flat(phrase).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const rows = await db.$queryRaw<
    {
      pdf_id: string;
      file_name: string;
      page_number: number;
      start: number;
      end: number;
      text: string;
    }[]
  >`
    SELECT c.pdf_id, p.file_name, c.page_number, c.start, c."end", c.text
    FROM pdf_chunks c JOIN pdfs p ON p.id = c.pdf_id
    WHERE c.pdf_id = ANY(${pdfIds}::text[]) AND lower(regexp_replace(c.text, '\\s+', ' ', 'g')) LIKE ${pattern}
    ORDER BY c.chunk_index LIMIT 1`;
  const r = rows[0];
  return r
    ? {
        label,
        kind: 'passage',
        pdfId: r.pdf_id,
        fileName: r.file_name,
        page: r.page_number,
        text: r.text,
        start: r.start,
        end: r.end,
        score: null,
        highlightId: null,
      }
    : null;
}

/** The words of a page around a phrase, as a reader's selection of about `length` characters starting at the phrase. */
async function selection(
  db: PrismaClient,
  pdfId: string,
  page: number,
  phrase: string,
  length: number,
) {
  const row = await db.pdfPage.findUnique({
    where: { pdf_id_page_number: { pdf_id: pdfId, page_number: page } },
    select: { text: true },
  });
  if (!row) return null;
  const text = row.text.replace(/\s+/g, ' ');
  const at = text.toLowerCase().indexOf(phrase.toLowerCase());
  if (at < 0) return null;
  let end = Math.min(text.length, at + Math.max(length, phrase.length));
  const stop = text.slice(end).search(/[.;]\s/);
  if (stop >= 0 && stop < 120) end += stop + 1;
  return text.slice(at, end).trim();
}

/* ---------- Placing highlights on the words ---------- */

type TextItem = {
  str: string;
  transform: number[];
  width: number;
  height: number;
};
/** The little of pdf.js this file uses. */
interface PdfJs {
  getDocument(options: { data: Uint8Array; verbosity: number }): {
    promise: Promise<{
      getPage(n: number): Promise<{
        getViewport(options: { scale: number }): {
          transform: number[];
          width: number;
          height: number;
        };
        getTextContent(): Promise<{ items: unknown[] }>;
      }>;
      destroy(): Promise<void>;
    }>;
  };
  Util: { transform(a: number[], b: number[]): number[] };
}
// pdf.js is an ES module; a Function keeps TypeScript from turning the import into require().
// eslint-disable-next-line @typescript-eslint/no-implied-eval
const importEsm = new Function('specifier', 'return import(specifier)') as (
  s: string,
) => Promise<PdfJs>;

/** Rectangles, as percentages of the page, of the text runs that hold the phrase. */
async function rectsFor(bytes: Buffer, page: number, phrase: string) {
  const pdfjs = await importEsm('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({
    data: new Uint8Array(bytes),
    verbosity: 0,
  }).promise;
  try {
    const p = await doc.getPage(page);
    const viewport = p.getViewport({ scale: 1 });
    const content = await p.getTextContent();
    const items = (content.items as TextItem[]).filter(
      (i) => typeof i.str === 'string',
    );
    let joined = '';
    const spans: { from: number; to: number; item: TextItem }[] = [];
    for (const item of items) {
      const from = joined.length;
      joined += item.str + ' ';
      spans.push({ from, to: joined.length, item });
    }
    const norm = joined.replace(/\s+/g, ' ').toLowerCase();
    // Offsets shift when runs of spaces collapse, so search in a map from the normalised text back to the joined one.
    const map: number[] = [];
    let out = '';
    for (let i = 0; i < joined.length; i++) {
      if (/\s/.test(joined[i]) && out.endsWith(' ')) continue;
      map.push(i);
      out += /\s/.test(joined[i]) ? ' ' : joined[i].toLowerCase();
    }
    const at = norm.indexOf(phrase.toLowerCase().replace(/\s+/g, ' '));
    if (at < 0) return null;
    const start = map[at];
    const end = map[Math.min(map.length - 1, at + phrase.length - 1)];
    const rects = spans
      .filter((s) => s.to > start && s.from <= end && s.item.str.trim())
      .map(({ item }) => {
        const t = pdfjs.Util.transform(viewport.transform, item.transform);
        const height = Math.hypot(t[2], t[3]);
        return {
          x: (t[4] / viewport.width) * 100,
          y: ((t[5] - height) / viewport.height) * 100,
          width: (item.width / viewport.width) * 100,
          height: ((height * 1.15) / viewport.height) * 100,
        };
      })
      .filter(
        (r) =>
          r.width > 0 &&
          r.x >= 0 &&
          r.y >= 0 &&
          r.x + r.width <= 100 &&
          r.y + r.height <= 100,
      );
    return rects.length ? rects : null;
  } finally {
    await doc.destroy();
  }
}

/* ---------- The runner ---------- */

export async function seedPapers(
  db: PrismaClient,
  world: World,
  log: (line: string) => void,
) {
  const s = services();
  try {
    const ready = await bringIn(db, log, s);
    const readyKeys = new Set(ready.map((p) => p.key));

    /* Highlights and comments, placed on the words. */
    const highlightRows: Row[] = [];
    const files = new Map<string, Buffer>();
    for (const [i, h] of HIGHLIGHTS.entries()) {
      const paper = paperByKey.get(h.paper)!;
      if (!readyKeys.has(h.paper)) continue;
      const pdf = await db.pDF.findUnique({
        where: { id: pdfIdOf(paper) },
        select: { s3_key: true },
      });
      if (!pdf) continue;
      if (!files.has(h.paper))
        files.set(h.paper, await s.storage.downloadFile(pdf.s3_key));
      const rects = await rectsFor(files.get(h.paper)!, h.page, h.phrase);
      if (!rects) {
        log(
          `    highlight ${i} on ${h.paper} page ${h.page}: phrase not found, left out`,
        );
        continue;
      }
      const box = rects.reduce(
        (b, r) => ({
          x: Math.min(b.x, r.x),
          y: Math.min(b.y, r.y),
          right: Math.max(b.right, r.x + r.width),
          bottom: Math.max(b.bottom, r.y + r.height),
        }),
        { x: 100, y: 100, right: 0, bottom: 0 },
      );
      const at = new Date(Date.now() - h.day * DAY - (i + 1) * 17 * MINUTE);
      highlightRows.push({
        id: demoId(`highlight:${i}`),
        pdf_id: pdfIdOf(paper),
        page_number: h.page,
        text_content: h.phrase,
        bounding_box: {
          x: box.x,
          y: box.y,
          width: box.right - box.x,
          height: box.bottom - box.y,
        },
        rects,
        color: h.color,
        note: h.note ?? null,
        is_comment: Boolean(h.note),
        created_by: personId(h.by),
        created_at: at,
        updated_at: at,
        edited_at: null,
      });
    }
    await upsert(db, 'pdf_highlights', highlightRows);

    /* Questions with quotes and replies with citations. */
    const messages = new Map(world.messages.map((m) => [m.id, m]));
    const rows: Row[] = [];
    const sources: Row[] = [];
    let cited = 0;
    let dropped = 0;
    for (const turn of world.paperTurns) {
      const chat = CHATS.find((c) => c.key === turn.chatKey)!;
      const spec = chat.turns[turn.turnIndex];
      const papers = (chat.papers ?? [])
        .filter((k) => readyKeys.has(k))
        .map((k) => paperByKey.get(k)!);
      if (!papers.length) continue;
      const pdfIds = papers.map(pdfIdOf);
      const question = messages.get(turn.questionId)!;
      rows.push(question);
      // Quotes sent from the reader with the question.
      const quotes: Omit<OfferedSource, 'label'>[] = [];
      for (const q of spec.quotes ?? []) {
        const paper = paperByKey.get(q.paper)!;
        const text = await selection(
          db,
          pdfIdOf(paper),
          q.page,
          q.phrase,
          q.length ?? 200,
        );
        if (!text) {
          log(`    quote on ${q.paper} page ${q.page} not found, left out`);
          continue;
        }
        const highlight = highlightRows.find(
          (h) =>
            h.pdf_id === pdfIdOf(paper) &&
            h.page_number === q.page &&
            String(h.text_content).toLowerCase() === q.phrase.toLowerCase(),
        );
        quotes.push({
          kind: 'quote',
          pdfId: pdfIdOf(paper),
          fileName: `arxiv_${paper.arxiv.replace(/\//g, '_')}.pdf`,
          page: q.page,
          text,
          start: null,
          end: null,
          score: null,
          highlightId: (highlight?.id as string) ?? null,
        });
      }
      for (const row of quoteRows(turn.questionId, quotes))
        sources.push({
          id: demoId(`quote:${turn.questionId}:${row.position}`),
          ...row,
          created_at: question.created_at,
        });
      // The sources retrieval offers for this question, as the streamed chat finds them.
      const offered = await retrieveSources(db, {
        userId: question.user_id as string,
        chatId: question.chat_id,
        question: String(question.content),
        quoted: quotes,
      });
      for (const replyId of turn.replyIds) {
        const reply = messages.get(replyId)!;
        let text = String(reply.content);
        const used = [...offered];
        for (const match of [...text.matchAll(/\{\{cite:([^}]+)\}\}/g)]) {
          const phrase = match[1];
          let source = used.find((o) => flat(o.text).includes(flat(phrase)));
          if (!source) {
            const extra = await passageWith(
              db,
              pdfIds,
              phrase,
              `Source ${used.length + 1}`,
            );
            if (extra) {
              used.push(extra);
              source = extra;
            }
          }
          if (source) cited++;
          else {
            dropped++;
            log(
              `    no passage of ${papers.map((p) => p.key).join(', ')} contains "${phrase}"; that citation is left out`,
            );
          }
          text = text.replace(match[0], source ? `[${source.label}]` : '');
        }
        text = text.replace(/ +([.,;])/g, '$1');
        rows.push({ ...reply, content: text });
        for (const row of citedRows(replyId, text, used))
          sources.push({
            id: demoId(`source:${replyId}:${row.position}`),
            ...row,
            created_at: reply.created_at,
          });
      }
    }
    await upsert(db, 'messages', rows);
    await upsert(db, 'message_sources', sources);
    log(
      `    ${ready.length} papers read; ${highlightRows.length} highlights; ${sources.length} sources (${cited} citations placed, ${dropped} left out)`,
    );
  } finally {
    await s.prisma.$disconnect();
  }
}

/** Removes the stored files of this seed's papers (by their rows), before the rows themselves go with their chats. */
export const paperIds = {
  async removeStored(db: PrismaClient): Promise<number> {
    const ids = PAPERS.map(pdfIdOf);
    const rows = await db.pDF.findMany({
      where: { id: { in: ids } },
      select: { s3_key: true },
    });
    if (!rows.length) return 0;
    const s = services();
    try {
      for (const row of rows)
        await s.storage.deleteFile(row.s3_key).catch(() => undefined);
    } finally {
      await s.prisma.$disconnect();
    }
    return rows.length;
  },
};
