/**
 * The database side of retrieval: which chats a question may search, the full-text query over their passages (pdf_chunks and recording_passages, whose `tsv` Postgres generates), the stored vectors of the candidates when an embeddings provider ranks them by meaning too, the opening passages when nothing matches, a whole recording in sections, and a quoted passage's place in its page. Every query binds its values as parameters. What to keep is decided in retrieval.ts, which also drops any row from a chat the asker may not search, so a mistake here cannot leak a passage.
 */
import type { PrismaService } from '../prisma/prisma.service';
import { fromBytes } from './embeddings/embedding-vectors';
import { LIVE_CHAT, LIVE_PDF, LIVE_RECORDING } from '../common/access/trash';
import {
  memberProjectOf,
  openingLinkedPassages,
  searchLinkedPassages,
} from '../connections/source-retrieval';
import {
  MAX_PASSAGES,
  MEANING_CANDIDATES,
  anyWordsQuery,
  asksAboutWholePaper,
  choosePassages,
  fuseByMeaning,
  locateLoosely,
  searchableChatIds,
  sectionsOf,
  sourceOfGroup,
  wholeTarget,
  type OfferedSource,
  type PassageRow,
} from './retrieval';

/** A passage a person added to the question, as the stream's body carries it: from the reader (`pdf_id` and `page`), or from a recording's transcript (`recording_id` with its start and end in milliseconds). */
export interface QuoteInput {
  pdf_id?: string;
  page?: number;
  text: string;
  highlight_id?: string;
  recording_id?: string;
  start_ms?: number;
  end_ms?: number;
  source_file_id?: string;
  line_start?: number;
  line_end?: number;
}

/** How many candidates the full-text query returns before choosing. */
const CANDIDATES = 40;

/** Ranks a question's candidates by meaning as well as by words (ai/embeddings/embeddings.service.ts), when an embeddings provider is set. */
export interface MeaningSearch {
  /** The question's vector and the label of the space it is in; null when there is none to be had (the provider failed, or is not set). */
  embedQuestion(
    question: string,
  ): Promise<{ vector: Float32Array; tag: string } | null>;
}

/** The stored vectors of these passages that were made in the space `tag` names, by passage id; a passage not yet embedded, or embedded with another model, has none. */
export async function storedVectors(
  db: Db,
  rows: PassageRow[],
  tag: string,
): Promise<Map<string, Float32Array>> {
  const ids = (pick: (row: PassageRow) => boolean) => [
    ...new Set(rows.filter(pick).map((row) => row.chunkId)),
  ];
  const papers = ids((row) => !row.recording && !row.file);
  const spoken = ids((row) => !!row.recording);
  const linked = ids((row) => !!row.file);
  type Raw = { id: string; embedding: Uint8Array | null };
  const [a, b, c] = await Promise.all([
    papers.length
      ? db.$queryRaw<Raw[]>`
          SELECT id, embedding FROM pdf_chunks
          WHERE id = ANY(${papers}::text[]) AND embedding_model = ${tag} AND embedding IS NOT NULL`
      : [],
    spoken.length
      ? db.$queryRaw<Raw[]>`
          SELECT id, embedding FROM recording_passages
          WHERE id = ANY(${spoken}::text[]) AND embedding_model = ${tag} AND embedding IS NOT NULL`
      : [],
    linked.length
      ? db.$queryRaw<Raw[]>`
          SELECT id, embedding FROM source_passages
          WHERE id = ANY(${linked}::text[]) AND embedding_model = ${tag} AND embedding IS NOT NULL`
      : [],
  ]);
  const out = new Map<string, Float32Array>();
  for (const row of [...a, ...b, ...c]) {
    const vector = fromBytes(row.embedding);
    if (vector) out.set(row.id, vector);
  }
  return out;
}

type Db = Pick<
  PrismaService,
  '$queryRaw' | 'chat' | 'pDF' | 'pdfPage' | 'recording' | 'sourceFile'
>;

/** The chats whose papers a question in `chatId` may search (see searchableChatIds). */
export async function searchableChats(
  db: Db,
  userId: string,
  chatId: string,
): Promise<string[]> {
  // trash: the asking chat passed the stream route's access check; its project's chats are filtered to those in use below.
  const chat = await db.chat.findUnique({
    where: { id: chatId },
    select: {
      project_id: true,
      project: {
        select: {
          created_by: true,
          members: {
            where: { user_id: userId, status: 'active' },
            select: { id: true },
          },
          // A chat in the trash is gone: its papers are not searched.
          chats: {
            where: LIVE_CHAT,
            select: {
              id: true,
              created_by: true,
              participants: {
                where: { user_id: userId },
                select: { id: true },
              },
            },
          },
        },
      },
    },
  });
  if (!chat) return [];
  return searchableChatIds({
    chatId,
    userId,
    projectOwnerId: chat.project?.created_by ?? null,
    projectMember: (chat.project?.members.length ?? 0) > 0,
    projectChats: (chat.project?.chats ?? []).map((c) => ({
      id: c.id,
      createdBy: c.created_by,
      participant: c.participants.length > 0,
    })),
  });
}

interface RawPassage {
  chunk_id: string;
  pdf_id: string;
  chat_id: string;
  file_name: string;
  page_number: number;
  chunk_index: number;
  start: number;
  end: number;
  text: string;
  word_count: number;
  score: number | string;
  source_type?: string | null;
}

/** How a paper came in when a linked source brought it (connections/): its text is then offered to the model as data. */
const LINKED_TYPES = new Set([
  'github',
  'drive',
  'dropbox',
  'onedrive',
  'test',
]);

const toRow = (r: RawPassage): PassageRow => ({
  chunkId: r.chunk_id,
  pdfId: r.pdf_id,
  ...(r.source_type && LINKED_TYPES.has(r.source_type)
    ? { untrusted: true }
    : {}),
  chatId: r.chat_id,
  fileName: r.file_name,
  page: Number(r.page_number),
  index: Number(r.chunk_index),
  start: Number(r.start),
  end: Number(r.end),
  text: r.text,
  words: Number(r.word_count),
  score: Number(r.score) || 0,
});

/**
 * The best passages for a question across the given chats' papers that are read. Candidates are the passages with any word of the question (websearch_to_tsquery over its words joined by "or", through the GIN index). Each is scored in 0..1: 0.7 for how much of the question it covers, each word weighted by how rare it is among these papers' passages (a paper's name outweighs "algorithm"), and 0.3 for ts_rank_cd normalised to 0..1 (how close together the words sit).
 */
export async function searchPassages(
  db: Db,
  chatIds: string[],
  question: string,
  limit = CANDIDATES,
): Promise<PassageRow[]> {
  const any = anyWordsQuery(question);
  if (!any || chatIds.length === 0) return [];
  const rows = await db.$queryRaw<RawPassage[]>`
    WITH scope AS (
      SELECT c.id, c.pdf_id, p.chat_id, p.file_name, p.source_type, c.page_number, c.chunk_index, c.start, c."end", c.text, c.word_count, c.tsv
      FROM pdf_chunks c
      JOIN pdfs p ON p.id = c.pdf_id
      WHERE p.chat_id = ANY(${chatIds}::text[])
        AND p.is_active
        AND p.deleted_at IS NULL
        AND p.text_status = 'ready'
    ),
    q AS (SELECT websearch_to_tsquery('english', ${any}) AS some_word),
    total AS (SELECT count(*)::float8 AS n FROM scope),
    terms AS (SELECT DISTINCT lexeme AS t FROM unnest(to_tsvector('english', ${question}))),
    weights AS (
      SELECT plainto_tsquery('simple', terms.t) AS tq,
             ln((total.n + 1) / ((SELECT count(*) FROM scope s WHERE s.tsv @@ plainto_tsquery('simple', terms.t)) + 0.5)) AS idf
      FROM terms CROSS JOIN total
    ),
    useful AS (SELECT tq, idf FROM weights WHERE idf > 0),
    hits AS (
      SELECT s.*, ts_rank_cd(s.tsv, q.some_word, 32) AS rank
      FROM scope s CROSS JOIN q
      WHERE numnode(q.some_word) > 0 AND s.tsv @@ q.some_word
    )
    SELECT h.id AS chunk_id, h.pdf_id, h.chat_id, h.file_name, h.source_type, h.page_number, h.chunk_index, h.start, h."end", h.text, h.word_count,
           0.7 * COALESCE((SELECT sum(u.idf) FROM useful u WHERE h.tsv @@ u.tq) / NULLIF((SELECT sum(idf) FROM useful), 0), 0) + 0.3 * h.rank AS score
    FROM hits h
    ORDER BY score DESC, h.pdf_id, h.chunk_index
    LIMIT ${limit}`;
  return rows.map(toRow);
}

/** The opening passages of the chat's own papers, newest paper first, for a question none of whose words is in them ("summarise this"). */
export async function openingPassages(
  db: Db,
  chatId: string,
  limit = MAX_PASSAGES,
): Promise<PassageRow[]> {
  const rows = await db.$queryRaw<RawPassage[]>`
    SELECT c.id AS chunk_id, c.pdf_id, p.chat_id, p.file_name, p.source_type, c.page_number, c.chunk_index, c.start, c."end", c.text, c.word_count, 0 AS score
    FROM pdf_chunks c
    JOIN pdfs p ON p.id = c.pdf_id
    WHERE p.chat_id = ${chatId}
      AND p.is_active
      AND p.deleted_at IS NULL
      AND p.text_status = 'ready'
    ORDER BY c.chunk_index ASC, p.uploaded_at DESC
    LIMIT ${limit}`;
  // Equal scores, so the reading order decides: a little less for each later passage.
  return rows
    .map(toRow)
    .map((row, i) => ({ ...row, score: Math.max(0, 0.001 - i * 0.0001) }));
}

interface RawSpoken {
  passage_id: string;
  recording_id: string;
  chat_id: string;
  title: string;
  passage_index: number;
  start_ms: number;
  end_ms: number;
  text: string;
  word_count: number;
  score: number | string;
}

const toSpoken = (r: RawSpoken): PassageRow => ({
  chunkId: r.passage_id,
  pdfId: '',
  recording: {
    id: r.recording_id,
    startMs: Number(r.start_ms),
    endMs: Number(r.end_ms),
  },
  chatId: r.chat_id,
  fileName: r.title,
  page: 0,
  index: Number(r.passage_index),
  start: 0,
  end: 0,
  text: r.text,
  words: Number(r.word_count),
  score: Number(r.score) || 0,
});

/** The best passages for a question across the given chats' recordings, scored as searchPassages scores a paper's (the same query over recording_passages). A recording being transcribed is searched as far as it has got; one in the trash is not. */
export async function searchRecordingPassages(
  db: Db,
  chatIds: string[],
  question: string,
  limit = CANDIDATES,
): Promise<PassageRow[]> {
  const any = anyWordsQuery(question);
  if (!any || chatIds.length === 0) return [];
  const rows = await db.$queryRaw<RawSpoken[]>`
    WITH scope AS (
      SELECT p.id, p.recording_id, r.chat_id, r.title, p.passage_index, p.start_ms, p.end_ms, p.text, p.word_count, p.tsv
      FROM recording_passages p
      JOIN recordings r ON r.id = p.recording_id
      WHERE r.chat_id = ANY(${chatIds}::text[])
        AND r.deleted_at IS NULL
    ),
    q AS (SELECT websearch_to_tsquery('english', ${any}) AS some_word),
    total AS (SELECT count(*)::float8 AS n FROM scope),
    terms AS (SELECT DISTINCT lexeme AS t FROM unnest(to_tsvector('english', ${question}))),
    weights AS (
      SELECT plainto_tsquery('simple', terms.t) AS tq,
             ln((total.n + 1) / ((SELECT count(*) FROM scope s WHERE s.tsv @@ plainto_tsquery('simple', terms.t)) + 0.5)) AS idf
      FROM terms CROSS JOIN total
    ),
    useful AS (SELECT tq, idf FROM weights WHERE idf > 0),
    hits AS (
      SELECT s.*, ts_rank_cd(s.tsv, q.some_word, 32) AS rank
      FROM scope s CROSS JOIN q
      WHERE numnode(q.some_word) > 0 AND s.tsv @@ q.some_word
    )
    SELECT h.id AS passage_id, h.recording_id, h.chat_id, h.title, h.passage_index, h.start_ms, h.end_ms, h.text, h.word_count,
           0.7 * COALESCE((SELECT sum(u.idf) FROM useful u WHERE h.tsv @@ u.tq) / NULLIF((SELECT sum(idf) FROM useful), 0), 0) + 0.3 * h.rank AS score
    FROM hits h
    ORDER BY score DESC, h.recording_id, h.passage_index
    LIMIT ${limit}`;
  return rows.map(toSpoken);
}

/** The newest recording of the chat that has a transcript, whole, as its passages in order, with when it was added; null when the chat has none. */
export async function wholeRecording(
  db: Db,
  chatId: string,
): Promise<{ addedAt: Date; passages: PassageRow[] } | null> {
  const recording = await db.recording.findFirst({
    where: { chat_id: chatId, ...LIVE_RECORDING, passages: { some: {} } },
    orderBy: { created_at: 'desc' },
    select: { id: true, created_at: true },
  });
  if (!recording) return null;
  const rows = await db.$queryRaw<RawSpoken[]>`
    SELECT p.id AS passage_id, p.recording_id, r.chat_id, r.title, p.passage_index, p.start_ms, p.end_ms, p.text, p.word_count, 0 AS score
    FROM recording_passages p
    JOIN recordings r ON r.id = p.recording_id
    WHERE p.recording_id = ${recording.id}
    ORDER BY p.passage_index ASC`;
  return { addedAt: recording.created_at, passages: rows.map(toSpoken) };
}

/** When the chat's newest paper that is read was added; null when it has none. */
async function newestPaperAt(db: Db, chatId: string): Promise<Date | null> {
  const paper = await db.pDF.findFirst({
    where: { chat_id: chatId, ...LIVE_PDF, text_status: 'ready' },
    orderBy: { uploaded_at: 'desc' },
    select: { uploaded_at: true },
  });
  return paper?.uploaded_at ?? null;
}

/** How much of a recording is offered when no word of the question is in the chat's papers or recordings. */
const FALLBACK_SECTIONS = { sectionWords: 400, sections: 4, words: 1_600 };

/** At most this many quoted passages, of at most this many characters each, go with one question. */
export const MAX_QUOTES = 5;
export const MAX_QUOTE_CHARS = 4_000;

/** The person's quoted passages as sources, each checked against a paper or a recording of a chat they may search (a quote from anywhere else is dropped), with its offsets in the page's text when it can be found there, or its times in the recording. */
export async function quoteSources(
  db: Db,
  chatIds: string[],
  quotes: QuoteInput[],
  /** The project whose own links the person may quote from (memberProjectOf); null for none. */
  projectId: string | null = null,
): Promise<Omit<OfferedSource, 'label'>[]> {
  if (quotes.length === 0) return [];
  const ids = (key: 'pdf_id' | 'recording_id' | 'source_file_id') => [
    ...new Set(quotes.flatMap((q) => (q[key] ? [q[key]] : []))),
  ];
  const pdfs = ids('pdf_id').length
    ? await db.pDF.findMany({
        where: {
          id: { in: ids('pdf_id') },
          chat_id: { in: chatIds },
          // A quote from a paper in the trash is dropped like one from anywhere else.
          ...LIVE_PDF,
        },
        select: { id: true, file_name: true },
      })
    : [];
  const recordings = ids('recording_id').length
    ? await db.recording.findMany({
        where: {
          id: { in: ids('recording_id') },
          chat_id: { in: chatIds },
          ...LIVE_RECORDING,
        },
        select: { id: true, title: true, duration_ms: true },
      })
    : [];
  // A linked file is quoted from the version the viewer showed, whether or not a newer one has been read since, so the quote opens exactly what was chosen.
  const files = ids('source_file_id').length
    ? await db.sourceFile.findMany({
        where: {
          id: { in: ids('source_file_id') },
          source: {
            OR: [
              { chat_id: { in: chatIds } },
              ...(projectId ? [{ project_id: projectId }] : []),
            ],
          },
        },
        select: { id: true, path: true },
      })
    : [];
  const names = new Map(pdfs.map((p) => [p.id, p.file_name]));
  const spoken = new Map(recordings.map((r) => [r.id, r]));
  const linked = new Map(files.map((f) => [f.id, f.path]));
  const out: Omit<OfferedSource, 'label'>[] = [];
  for (const quote of quotes.slice(0, MAX_QUOTES)) {
    const text = quote.text.trim().slice(0, MAX_QUOTE_CHARS);
    if (!text) continue;
    if (quote.source_file_id) {
      const path = linked.get(quote.source_file_id);
      if (!path) continue;
      const lines =
        quote.line_start !== undefined
          ? {
              lineStart: quote.line_start,
              lineEnd: Math.max(quote.line_start, quote.line_end ?? 0),
            }
          : { lineStart: 0, lineEnd: 0 };
      out.push({
        kind: 'quote',
        pdfId: '',
        file: { id: quote.source_file_id, ...lines },
        // Words from a provider are data to the model, whoever chose them.
        untrusted: true,
        fileName: path,
        page: lines.lineStart > 0 ? 0 : (quote.page ?? 0),
        text,
        start: null,
        end: null,
        score: null,
        highlightId: null,
      });
      continue;
    }
    if (quote.recording_id) {
      const recording = spoken.get(quote.recording_id);
      if (!recording) continue;
      // Times are kept inside the recording, so a stored quote always opens somewhere in it.
      const startMs = Math.min(
        Math.max(0, quote.start_ms ?? 0),
        recording.duration_ms,
      );
      out.push({
        kind: 'quote',
        pdfId: '',
        recording: {
          id: recording.id,
          startMs,
          endMs: Math.min(
            Math.max(startMs, quote.end_ms ?? startMs),
            recording.duration_ms,
          ),
        },
        fileName: recording.title,
        page: 0,
        text,
        start: null,
        end: null,
        score: null,
        highlightId: null,
      });
      continue;
    }
    if (!quote.pdf_id || !quote.page) continue;
    const fileName = names.get(quote.pdf_id);
    if (!fileName) continue;
    const page = await db.pdfPage.findUnique({
      where: {
        pdf_id_page_number: { pdf_id: quote.pdf_id, page_number: quote.page },
      },
      select: { text: true },
    });
    const at = page ? locateLoosely(page.text, text) : null;
    out.push({
      kind: 'quote',
      pdfId: quote.pdf_id,
      fileName,
      page: quote.page,
      text,
      start: at?.start ?? null,
      end: at?.end ?? null,
      score: null,
      highlightId: quote.highlight_id ?? null,
    });
  }
  return out;
}

/**
 * The sources offered for one question: the person's quotes first (already checked by quoteSources, or read back from the question's stored quotes), then the best passages of the papers and the recordings they may search, each labelled Source 1, Source 2, and on. A question about a thing as a whole ("Summarise this paper", "Outline the lecture"), or one none of whose words match, reads the chat's own newest thing instead: a paper's opening passages, or a recording from start to end in sections (the words of the question say which; when they do not, the one added last). A passage that a quote already covers is not offered twice.
 */
export async function retrieveSources(
  db: Db,
  input: {
    userId: string;
    chatId: string;
    question: string;
    quoted?: Omit<OfferedSource, 'label'>[];
    /** Set when an embeddings provider is: the candidates are then widened and ranked by meaning too (fuseByMeaning). */
    meaning?: MeaningSearch | null;
  },
): Promise<OfferedSource[]> {
  const chatIds = await searchableChats(db, input.userId, input.chatId);
  if (chatIds.length === 0) return [];
  const quoted = input.quoted ?? [];
  const overlapsQuote = (row: PassageRow) =>
    quoted.some((q) =>
      row.recording
        ? q.recording?.id === row.recording.id &&
          q.recording.startMs < row.recording.endMs &&
          row.recording.startMs < q.recording.endMs
        : !q.recording &&
          q.pdfId === row.pdfId &&
          q.page === row.page &&
          q.start !== null &&
          q.end !== null &&
          q.start < row.end &&
          row.start < q.end,
    );
  // A question about a thing as a whole ("Summarise this paper") reads it from its start; any other searches, and falls back to that when nothing matches.
  const whole = asksAboutWholePaper(input.question);
  // The files linked from GitHub, Google Drive, or Dropbox: those of the chats above, and of the chat's project for its owner and members (connections/source-retrieval.ts).
  const linked = {
    chatId: input.chatId,
    chatIds,
    projectId: await memberProjectOf(db, input.userId, input.chatId),
  };
  // The question is embedded while the words are searched; a failure there leaves the full-text ranking as it is.
  const asked =
    input.meaning && !whole
      ? input.meaning.embedQuestion(input.question).catch(() => null)
      : null;
  const limit = asked ? MEANING_CANDIDATES : undefined;
  let candidates = whole
    ? []
    : [
        ...(await searchPassages(db, chatIds, input.question, limit)),
        ...(await searchRecordingPassages(db, chatIds, input.question, limit)),
        ...(await searchLinkedPassages(db, linked, input.question, limit)),
      ];
  if (asked && candidates.length) {
    const question = await asked;
    if (question)
      candidates = fuseByMeaning(
        candidates,
        await storedVectors(db, candidates, question.tag),
        question.vector,
      );
  }
  let groups: PassageRow[][];
  if (candidates.length === 0) {
    const target = wholeTarget(input.question);
    const recording =
      target === 'paper' ? null : await wholeRecording(db, input.chatId);
    const paperAt =
      recording && target === 'either'
        ? await newestPaperAt(db, input.chatId)
        : null;
    if (recording && !(paperAt && paperAt > recording.addedAt))
      groups = sectionsOf(
        recording.passages.filter((row) => !overlapsQuote(row)),
        // Asked about as a whole, all of it; when only no word matched, a few sections spread over it, as a paper's opening passages are.
        whole ? undefined : FALLBACK_SECTIONS,
      );
    else {
      candidates =
        target === 'recording' ? [] : await openingPassages(db, input.chatId);
      groups = choosePassages(
        candidates.filter((row) => !overlapsQuote(row)),
        chatIds,
      );
    }
  } else
    groups = choosePassages(
      candidates.filter((row) => !overlapsQuote(row)),
      chatIds,
    );
  // Nothing in the chat's papers or recordings to fall back on: the opening passages of what is linked.
  if (groups.length === 0)
    groups = choosePassages(await openingLinkedPassages(db, linked), chatIds);
  return [
    ...quoted.map((q, i) => ({ ...q, label: `Source ${i + 1}` })),
    ...groups.map((group, i) =>
      sourceOfGroup(group, `Source ${quoted.length + i + 1}`),
    ),
  ];
}
