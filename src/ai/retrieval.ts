/**
 * Retrieval from a chat's papers and recordings, without the framework: how a page's text is cut into passages, which chats' papers a question may search, how the best passages are chosen and joined, how the full-text ranking is fused with a ranking by meaning when an embeddings provider is set, how a whole recording is offered in sections, and how a reply's citations are read back. The database side (the passages tables and their full-text queries) is in retrieval-store.ts; this module only decides, so every rule here is unit tested. A recording's transcript is cut into its passages where it is transcribed (modules/recordings/transcript.ts).
 */

/** A passage cut from one page: its place in the page's text (end exclusive) and its words. */
export interface PageChunk {
  page: number;
  start: number;
  end: number;
  text: string;
  words: number;
}

/** A passage aims for this many words, closing early at a sentence end once it has the least. */
export const CHUNK_MIN_WORDS = 150;
export const CHUNK_TARGET_WORDS = 200;
export const CHUNK_MAX_WORDS = 250;
/** A page's last passage shorter than this joins the one before it when they fit together. */
const CHUNK_TAIL_WORDS = 60;

const countWords = (text: string) => (text.match(/\S+/g) ?? []).length;

/** The sentences of a page as [start, end) ranges over its text: a sentence ends at . ! or ? (and a closing bracket or quote after it) followed by space and something that can open a sentence, or at a paragraph break (a blank line). Ranges cover the text without gaps, so their union is the page. */
export function sentenceRanges(text: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  const boundary = /([.!?][)\]"'’”]*)(\s+)(?=[A-Z0-9(["'‘“$\\])|\n\s*\n/g;
  let from = 0;
  for (const match of text.matchAll(boundary)) {
    const at = match.index ?? 0;
    // The sentence keeps its full stop; the space after it starts the next range.
    const end = match[1] !== undefined ? at + match[1].length : at;
    if (end > from) out.push([from, end]);
    from = end;
  }
  if (from < text.length) out.push([from, text.length]);
  return out;
}

/** The range without the space at either end, or null when it is all space. */
function trimRange(
  text: string,
  start: number,
  end: number,
): [number, number] | null {
  while (start < end && /\s/.test(text[start])) start++;
  while (end > start && /\s/.test(text[end - 1])) end--;
  return end > start ? [start, end] : null;
}

/** A run longer than the most a passage holds, cut at word boundaries into pieces of at most `max` words. */
function splitLong(
  text: string,
  start: number,
  end: number,
  max: number,
): Array<[number, number]> {
  const words = [...text.slice(start, end).matchAll(/\S+/g)];
  const out: Array<[number, number]> = [];
  for (let i = 0; i < words.length; i += max) {
    const first = words[i];
    const last = words[Math.min(i + max, words.length) - 1];
    out.push([
      start + (first.index ?? 0),
      start + (last.index ?? 0) + last[0].length,
    ]);
  }
  return out;
}

/**
 * Cuts one page's text into passages of about 150 to 250 words that end at a sentence end or a paragraph break where they can, each with its character offsets in the page's text, so `text.slice(start, end)` is the passage exactly. A sentence longer than the most a passage holds is cut at word boundaries. A short last passage joins the one before it when the two fit.
 */
export function chunkPage(text: string, page: number): PageChunk[] {
  const pieces: Array<[number, number, number]> = [];
  for (const [s, e] of sentenceRanges(text)) {
    const trimmed = trimRange(text, s, e);
    if (!trimmed) continue;
    const words = countWords(text.slice(trimmed[0], trimmed[1]));
    if (words > CHUNK_MAX_WORDS) {
      for (const [a, b] of splitLong(
        text,
        trimmed[0],
        trimmed[1],
        CHUNK_TARGET_WORDS,
      ))
        pieces.push([a, b, countWords(text.slice(a, b))]);
    } else pieces.push([trimmed[0], trimmed[1], words]);
  }
  const ranges: Array<[number, number, number]> = [];
  let open: [number, number, number] | null = null;
  for (let i = 0; i < pieces.length; i++) {
    const [s, e, w] = pieces[i];
    if (open && open[2] + w > CHUNK_MAX_WORDS) {
      ranges.push(open);
      open = null;
    }
    open = open ? [open[0], e, open[2] + w] : [s, e, w];
    const next = pieces[i + 1];
    if (
      open[2] >= CHUNK_TARGET_WORDS ||
      (open[2] >= CHUNK_MIN_WORDS &&
        next &&
        open[2] + next[2] > CHUNK_MAX_WORDS)
    ) {
      ranges.push(open);
      open = null;
    }
  }
  if (open) {
    const last = ranges[ranges.length - 1];
    if (
      last &&
      open[2] < CHUNK_TAIL_WORDS &&
      last[2] + open[2] <= CHUNK_MAX_WORDS + CHUNK_TAIL_WORDS
    )
      ranges[ranges.length - 1] = [last[0], open[1], last[2] + open[2]];
    else ranges.push(open);
  }
  return ranges.map(([start, end, words]) => ({
    page,
    start,
    end,
    text: text.slice(start, end),
    words,
  }));
}

/** Every page's passages in reading order, numbered across the whole PDF. */
export function chunkPages(
  pages: Array<{ page: number; text: string }>,
): Array<PageChunk & { index: number }> {
  const out: Array<PageChunk & { index: number }> = [];
  for (const { page, text } of [...pages].sort((a, b) => a.page - b.page))
    for (const chunk of chunkPage(text, page))
      out.push({ ...chunk, index: out.length });
  return out;
}

/* ---------- Which chats' papers a question may search ---------- */

/** A chat of the asker's project, with only what decides whether the asker may read it. */
export interface ProjectChatAccess {
  id: string;
  createdBy: string | null;
  /** Whether the asker is a participant of that chat. */
  participant: boolean;
}

/**
 * The chats whose papers a question in `chatId` may search: the chat itself (the caller has already checked the asker may write in it), and when it belongs to a project, the project's other chats the asker may read: all of them for the project's owner and its active members, otherwise only the ones they own or take part in. Mirrors common/access/chat-access.ts.
 */
export function searchableChatIds(input: {
  chatId: string;
  userId: string;
  projectOwnerId: string | null;
  projectMember: boolean;
  projectChats: ProjectChatAccess[];
}): string[] {
  const ids = new Set<string>([input.chatId]);
  const wholeProject =
    input.projectOwnerId === input.userId || input.projectMember;
  for (const chat of input.projectChats)
    if (wholeProject || chat.createdBy === input.userId || chat.participant)
      ids.add(chat.id);
  return [...ids];
}

/* ---------- Choosing passages ---------- */

/** Where a passage of a recording's transcript is: the recording, and when the passage starts and ends in it. */
export interface RecordingSpan {
  id: string;
  startMs: number;
  endMs: number;
}

/** Where a passage of a linked file is: the file (one version of it) and the lines it covers, from 1, both included; both 0 for a page of a PDF kept with a project, whose `page` says where it is. */
export interface FileSpan {
  id: string;
  lineStart: number;
  lineEnd: number;
}

/** A passage as the store returns it. */
export interface PassageRow {
  chunkId: string;
  /** The PDF it is from; empty for a passage of a recording's transcript. */
  pdfId: string;
  /** Set for a passage of a recording's transcript, whose `page`, `start`, and `end` are then 0. */
  recording?: RecordingSpan | null;
  /** Set for a passage of a linked file (connections/), whose `start` and `end` are then 0. */
  file?: FileSpan | null;
  /** The passage is from a file brought in from a provider, so it is offered to the model as data inside the untrusted wrapper. */
  untrusted?: boolean;
  chatId: string;
  fileName: string;
  page: number;
  index: number;
  start: number;
  end: number;
  text: string;
  words: number;
  /** ts_rank_cd normalised to 0..1; 0 for a passage chosen without a match. */
  score: number;
}

/** A source offered to the model: one passage, or neighbouring passages of one page (or of one recording) joined. */
export interface OfferedSource {
  label: string;
  kind: 'quote' | 'passage';
  /** The PDF it is from; empty for a stretch of a recording. */
  pdfId: string;
  /** Set for a stretch of a recording's transcript, which has times and no page (`page` is then 0). */
  recording?: RecordingSpan | null;
  /** Set for lines of a linked file. */
  file?: FileSpan | null;
  untrusted?: boolean;
  fileName: string;
  page: number;
  /** The passage's text as the model reads it. */
  text: string;
  start: number | null;
  end: number | null;
  score: number | null;
  highlightId: string | null;
}

/** At most this many retrieved passages, and about this many words, go to the model for one question. */
export const MAX_PASSAGES = 8;
export const MAX_WORDS = 2_000;
/** The snippet a source carries for the reader is at most this long. */
export const SNIPPET_CHARS = 400;

/** The first `SNIPPET_CHARS` characters of a passage, cut at a word, with an ellipsis when cut. */
export function snippetOf(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= SNIPPET_CHARS) return flat;
  const cut = flat.slice(0, SNIPPET_CHARS - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > SNIPPET_CHARS * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/**
 * The passages to offer, from the store's ranked candidates: only those from chats the asker may search (a row from any other chat is dropped, whatever the store returned), best first, at most `MAX_PASSAGES` and about `MAX_WORDS` words (the best passage always goes, however long), then neighbours on the same page joined into one source and put back in reading order within each paper.
 */
export function choosePassages(
  candidates: PassageRow[],
  allowedChatIds: readonly string[],
  limits = { passages: MAX_PASSAGES, words: MAX_WORDS },
): PassageRow[][] {
  const allowed = new Set(allowedChatIds);
  const seen = new Set<string>();
  const picked: PassageRow[] = [];
  let words = 0;
  for (const row of [...candidates].sort((a, b) => b.score - a.score)) {
    if (!allowed.has(row.chatId) || seen.has(row.chunkId)) continue;
    if (picked.length >= limits.passages) break;
    if (picked.length > 0 && words + row.words > limits.words) continue;
    seen.add(row.chunkId);
    picked.push(row);
    words += row.words;
  }
  // Group neighbours: the same paper and page (or the same recording), consecutive passage numbers.
  const ordered = [...picked].sort((a, b) =>
    documentOf(a) === documentOf(b) ? a.index - b.index : 0,
  );
  const groups: PassageRow[][] = [];
  for (const row of ordered) {
    const group = groups.find((g) => {
      const last = g[g.length - 1];
      return (
        documentOf(last) === documentOf(row) &&
        last.page === row.page &&
        row.index === last.index + 1
      );
    });
    if (group) group.push(row);
    else groups.push([row]);
  }
  // The best source first, as the model and the reader see them.
  return groups.sort(
    (a, b) =>
      Math.max(...b.map((r) => r.score)) - Math.max(...a.map((r) => r.score)),
  );
}

/** The paper or the recording a passage is from, as one key. */
const documentOf = (row: PassageRow) =>
  row.recording
    ? `recording:${row.recording.id}`
    : row.file
      ? `file:${row.file.id}`
      : `pdf:${row.pdfId}`;

/** A group of neighbouring passages as one source: their text joined in page order, its offsets (or for a recording its times) spanning them, its score the best of them. */
export function sourceOfGroup(
  group: PassageRow[],
  label: string,
): OfferedSource {
  const rows = [...group].sort((a, b) => a.index - b.index);
  const first = rows[0].recording;
  const last = rows[rows.length - 1].recording;
  return {
    label,
    kind: 'passage',
    pdfId: rows[0].pdfId,
    ...(first && last
      ? {
          recording: {
            id: first.id,
            startMs: first.startMs,
            endMs: last.endMs,
          },
        }
      : {}),
    ...(rows[0].file
      ? {
          file: {
            id: rows[0].file.id,
            lineStart: rows[0].file.lineStart,
            lineEnd:
              rows[rows.length - 1].file?.lineEnd ?? rows[0].file.lineEnd,
          },
        }
      : {}),
    ...(rows.some((r) => r.untrusted) ? { untrusted: true } : {}),
    fileName: rows[0].fileName,
    page: rows[0].page,
    text: rows.map((r) => r.text).join('\n'),
    start: rows[0].start,
    end: rows[rows.length - 1].end,
    score: Math.round(Math.max(...rows.map((r) => r.score)) * 10_000) / 10_000,
    highlightId: null,
  };
}

/* ---------- Ranking by meaning ---------- */

/** How many full-text candidates of each kind (paper passages, recording passages, linked passages) are read when the question can also be ranked by meaning, instead of the usual 40: the words narrow the field, the meaning orders it. */
export const MEANING_CANDIDATES = 200;
/** Reciprocal rank fusion's constant: how much the top of each ranking outweighs what follows. 60 is the value it was published with and the usual one. */
export const FUSION_K = 60;

/**
 * The full-text candidates reordered by two rankings fused (reciprocal rank fusion): their full-text score, and the cosine of their stored vector with the question's. A passage scores 1/(k + its rank) in each ranking it is in, summed; one with no vector yet (the worker has not reached it) has only its full-text part. Scores are scaled so a passage first in both is 1. With no vector among the candidates the candidates come back as they were, so retrieval is then exactly the full-text search.
 */
export function fuseByMeaning(
  candidates: PassageRow[],
  vectors: ReadonlyMap<string, Float32Array>,
  question: Float32Array,
  k = FUSION_K,
): PassageRow[] {
  const near = new Map<string, number>();
  for (const row of candidates) {
    const vector = vectors.get(row.chunkId);
    if (!vector || near.has(row.chunkId)) continue;
    if (vector.length !== question.length) continue;
    let dot = 0;
    for (let i = 0; i < vector.length; i++) dot += vector[i] * question[i];
    near.set(row.chunkId, dot);
  }
  if (near.size === 0) return candidates;
  const byWords = new Map<string, number>();
  [...candidates]
    .sort((a, b) => b.score - a.score)
    .forEach((row, i) => {
      if (!byWords.has(row.chunkId)) byWords.set(row.chunkId, i + 1);
    });
  const byMeaning = new Map<string, number>();
  [...near.entries()]
    .sort((a, b) => b[1] - a[1])
    .forEach(([id], i) => byMeaning.set(id, i + 1));
  const best = 2 / (k + 1);
  return candidates
    .map((row) => {
      const words = byWords.get(row.chunkId)!;
      const meaning = byMeaning.get(row.chunkId);
      const fused = 1 / (k + words) + (meaning ? 1 / (k + meaning) : 0);
      return { ...row, score: fused / best };
    })
    .sort((a, b) => b.score - a.score);
}

/** The words of a question as an "any of these" web search query, for when no passage has them all: punctuation and search operators are dropped, so the store's websearch_to_tsquery reads plain words joined by "or". Null when nothing is left. */
export function anyWordsQuery(question: string): string | null {
  const words = question
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 1 && w !== 'or' && w !== 'and' && w !== 'not');
  const unique = [...new Set(words)].slice(0, 40);
  return unique.length ? unique.join(' or ') : null;
}

/** Words that name a recording ("Summarise the lecture"), and words that name a paper. */
const RECORDING_WORDS = new Set(
  'lecture lectures recording recordings talk talks seminar seminars video videos audio transcript class colloquium speaker lecturer'.split(
    ' ',
  ),
);
const PAPER_WORDS = new Set(
  'paper papers article document pdf file'.split(' '),
);

/** Words that ask about a paper or a recording as a whole rather than about something in it ("Summarise this paper", "Outline the lecture", "What is it about?"), and the small words around them. */
const WHOLE_PAPER_WORDS = new Set([
  ...'summarise summarize summary summarising summarizing overview gist tldr tl dr explain describe outline recap what whats is it this that the these those it about main point points idea ideas key give me please can you could would short brief briefly a an of in on for to and do does did say says said she he they contribution contributions takeaway takeaways are was were be whole entire full all structure sections topics covered cover'.split(
    ' ',
  ),
  ...RECORDING_WORDS,
  ...PAPER_WORDS,
]);

/** Whether a question asks about the papers as a whole, so their opening passages answer it better than a word search. */
export function asksAboutWholePaper(question: string): boolean {
  const words = question
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);
  return (
    words.length > 0 &&
    words.length <= 12 &&
    words.every((w) => WHOLE_PAPER_WORDS.has(w))
  );
}

/** Which kind of thing a whole-document question names: a recording ("the lecture"), a paper ("this PDF"), or neither ("summarise this"), in which case the newest thing in the chat is meant. */
export function wholeTarget(
  question: string,
): 'recording' | 'paper' | 'either' {
  const words = question
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .split(/\s+/);
  const recording = words.some((w) => RECORDING_WORDS.has(w));
  const paper = words.some((w) => PAPER_WORDS.has(w));
  return recording === paper ? 'either' : recording ? 'recording' : 'paper';
}

/** A whole recording is offered in sections of about this many words (about three minutes of speech), at most this many of them and about this many words in all; a longer one is offered as sections spread evenly over it. */
export const SECTION_WORDS = 400;
export const MAX_SECTIONS = 20;
export const MAX_SECTION_WORDS = 6_000;

/**
 * A whole recording as sources, for a question about it as a whole ("Outline the lecture"): its passages in order, joined into sections of about `SECTION_WORDS` words, each a source with the section's times. A recording too long to offer whole (more than `MAX_SECTIONS` sections or about `MAX_SECTION_WORDS` words) is offered as sections spread evenly from its start to its end, so an outline covers all of it rather than its first minutes.
 */
export function sectionsOf(
  passages: PassageRow[],
  limits = {
    sectionWords: SECTION_WORDS,
    sections: MAX_SECTIONS,
    words: MAX_SECTION_WORDS,
  },
): PassageRow[][] {
  const ordered = [...passages].sort((a, b) => a.index - b.index);
  const sections: PassageRow[][] = [];
  let open: PassageRow[] = [];
  let words = 0;
  for (const row of ordered) {
    if (open.length && words + row.words > limits.sectionWords) {
      sections.push(open);
      open = [];
      words = 0;
    }
    open.push(row);
    words += row.words;
  }
  if (open.length) sections.push(open);
  const total = sections.reduce(
    (sum, section) => sum + section.reduce((s, r) => s + r.words, 0),
    0,
  );
  const fit = Math.max(
    1,
    Math.min(
      limits.sections,
      Math.floor((limits.words / Math.max(1, total)) * sections.length),
    ),
  );
  if (sections.length <= fit) return sections;
  // Evenly spread, always with the first and the last section.
  const picked = new Set<number>();
  for (let i = 0; i < fit; i++)
    picked.add(
      fit === 1 ? 0 : Math.round((i * (sections.length - 1)) / (fit - 1)),
    );
  return sections.filter((_, index) => picked.has(index));
}

/* ---------- Locating a quoted passage ---------- */

/** Where `needle` sits in `haystack`, ignoring every difference of spacing, line breaks, and case, as character offsets in `haystack` (end exclusive); null when it is not there. A reader's selection and the server's text of the same page differ only in how lines and spaces were joined. */
export function locateLoosely(
  haystack: string,
  needle: string,
): { start: number; end: number } | null {
  const flat: number[] = [];
  let flatText = '';
  for (let i = 0; i < haystack.length; i++) {
    if (/\s/.test(haystack[i])) continue;
    flat.push(i);
    flatText += haystack[i].toLowerCase();
  }
  const target = needle.replace(/\s+/g, '').toLowerCase();
  if (!target) return null;
  const at = flatText.indexOf(target);
  if (at < 0) return null;
  return { start: flat[at], end: flat[at + target.length - 1] + 1 };
}

/* ---------- Reading a reply's citations ---------- */

/** The source numbers a reply cites, in the order it first cites them: `[Source 2]`, and each number of `[Source 1, Source 3]`. */
export function citedNumbers(text: string): number[] {
  const out: number[] = [];
  for (const group of text.matchAll(/\[(Source \d+(?:\s*,\s*Source \d+)*)\]/g))
    for (const label of group[1].matchAll(/Source (\d+)/g)) {
      const n = Number(label[1]);
      if (!out.includes(n)) out.push(n);
    }
  return out;
}

/** The offered sources a reply actually cited, in the order it cited them; a label that names no offered source is ignored. */
export function citedSources<T extends { label: string }>(
  text: string,
  offered: readonly T[],
): T[] {
  return citedNumbers(text).flatMap((n) =>
    offered.filter((source) => source.label === `Source ${n}`),
  );
}
