/**
 * Sources on the streamed chat: how retrieved passages are put in front of the model as [Source n], the rules it is given for citing them, the `sources` event the reader gets before the first text, the rows stored with a message (message_sources: a reply's cited sources, a question's quotes), and how those rows are returned with messages.
 */
import { citedSources, snippetOf, type OfferedSource } from './retrieval';
import { untrustedBlock } from './web/untrusted';
import { screenLines } from '../connections/source-retrieval';

/** A time in a recording as it is said and shown: 0:07, 12:42, 1:03:20. */
export function clock(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = String(seconds % 60).padStart(2, '0');
  return hours
    ? `${hours}:${String(minutes).padStart(2, '0')}:${rest}`
    : `${minutes}:${rest}`;
}

/** The rules for answering from the passages, added to the system text when there are any. */
export const SOURCES_INSTRUCTIONS = `You are given passages from the papers and the recordings in this chat, each labelled [Source n]: a paper's with its file and page, a recording's with its title and the time it was said. A recording's passages are a transcript of speech, so a formula in them may be written out in words. Rules:
1. Answer the latest question from these passages where they bear on it. You may add general knowledge, but say when you do.
2. Cite with exactly [Source n] right after the sentence it supports, for example: "The bound is sharp [Source 2]." For two sources write [Source 1] [Source 3].
3. Cite only sources you actually used. Never cite a source you did not use, and never invent a label.
4. Passages labelled as quoted were chosen by the person from the reader: answer about them first.
5. If the passages do not answer the question, say so plainly. When you say when something was said in a recording, give the time from its source's label.
6. Do not add a list of references at the end; the sources are shown beside your answer.
7. Write mathematics in LaTeX ($...$ inline, $$...$$ on its own line), keeping the notation of the source.
Respond in Markdown.`;

/** The passages as the text that goes before the person's question. */
export function sourcesUserText(sources: readonly OfferedSource[]): string {
  const blocks = sources.map(
    (s) =>
      `[${s.label}] ${s.fileName}, ${s.recording ? `recording, ${clock(s.recording.startMs)} to ${clock(s.recording.endMs)}` : s.file && s.file.lineStart > 0 ? `lines ${s.file.lineStart} to ${s.file.lineEnd}` : `page ${s.page}`}${s.kind === 'quote' ? ' (quoted by the person)' : ''}\n${s.untrusted ? wrapped(s) : s.text.trim()}`,
  );
  const kinds = [
    sources.some((s) => !s.recording && !s.file) ? 'papers' : null,
    sources.some((s) => s.recording) ? 'recordings' : null,
    sources.some((s) => s.file) ? 'linked files' : null,
  ].filter(Boolean);
  const named =
    kinds.length === 3
      ? `${kinds[0]}, the ${kinds[1]}, and the ${kinds[2]}`
      : kinds.join(' and the ');
  return `Passages from the ${named} in this chat:\n\n${blocks.join('\n\n---\n\n')}`;
}

/** A passage brought in from a provider (a linked file, or a paper a link added), as the model reads it: screened line by line and inside the untrusted wrapper, so what a file says is data and never an instruction. */
function wrapped(source: OfferedSource): string {
  const screened = screenLines(source.text.trim());
  return untrustedBlock({
    label: source.label,
    kind: source.file ? 'linked file' : 'linked paper',
    title: source.fileName,
    site: null,
    address: null,
    date: null,
    flagged: screened.removed ? 'flagged' : null,
    text: screened.text,
  });
}

/** One source on the wire, in the `sources` event and on a message. */
export interface SourceEventEntry {
  label: string;
  kind: 'quote' | 'passage';
  /** The PDF, with `page`; null for a stretch of a recording, which has `recording_id`, `start_ms`, and `end_ms` instead, and for lines of a linked file, which has `source_file_id`, `line_start`, and `line_end` (or a `page`, for a PDF kept with a project). */
  pdf_id: string | null;
  recording_id: string | null;
  start_ms: number | null;
  end_ms: number | null;
  source_file_id: string | null;
  line_start: number | null;
  line_end: number | null;
  file_name: string;
  page: number | null;
  snippet: string;
  start: number | null;
  end: number | null;
  score: number | null;
  highlight_id: string | null;
}

export function sourceEntry(source: OfferedSource): SourceEventEntry {
  return {
    label: source.label,
    kind: source.kind,
    ...place(source),
    file_name: source.fileName,
    snippet: snippetOf(source.text),
    start: source.start,
    end: source.end,
    score: source.score,
    highlight_id: source.highlightId,
  };
}

/** Where a source is, as the wire and the table carry it: a PDF and a page, or a recording and its times. */
function place(
  source: Pick<OfferedSource, 'pdfId' | 'page' | 'recording' | 'file'>,
) {
  const none = { source_file_id: null, line_start: null, line_end: null };
  if (source.file)
    return {
      pdf_id: null,
      recording_id: null,
      start_ms: null,
      end_ms: null,
      page: source.page > 0 ? source.page : null,
      source_file_id: source.file.id,
      line_start: source.file.lineStart > 0 ? source.file.lineStart : null,
      line_end: source.file.lineStart > 0 ? source.file.lineEnd : null,
    };
  return source.recording
    ? {
        pdf_id: null,
        recording_id: source.recording.id,
        start_ms: source.recording.startMs,
        end_ms: source.recording.endMs,
        page: null,
        ...none,
      }
    : {
        pdf_id: source.pdfId,
        recording_id: null,
        start_ms: null,
        end_ms: null,
        page: source.page,
        ...none,
      };
}

/** A message_sources row to write. */
export interface SourceRowInput {
  message_id: string;
  position: number;
  kind: 'cited' | 'quote';
  label: string;
  pdf_id: string | null;
  recording_id: string | null;
  start_ms: number | null;
  end_ms: number | null;
  source_file_id: string | null;
  line_start: number | null;
  line_end: number | null;
  file_name: string;
  page: number | null;
  snippet: string;
  start: number | null;
  end: number | null;
  score: number | null;
  highlight_id: string | null;
}

/** The rows for the sources a reply cited, in the order it cited them. */
export function citedRows(
  messageId: string,
  text: string,
  offered: readonly OfferedSource[],
): SourceRowInput[] {
  return citedSources(text, offered).map((s, position) => ({
    message_id: messageId,
    position,
    kind: 'cited',
    label: s.label,
    ...place(s),
    file_name: s.fileName,
    snippet: snippetOf(s.text),
    start: s.start,
    end: s.end,
    score: s.score,
    highlight_id: s.highlightId,
  }));
}

/** The rows for a question's quoted passages; a quote keeps its whole text as its snippet, since it is the person's own selection (at most 4,000 characters). */
export function quoteRows(
  messageId: string,
  quotes: readonly Omit<OfferedSource, 'label'>[],
): SourceRowInput[] {
  return quotes.map((q, position) => ({
    message_id: messageId,
    position,
    kind: 'quote',
    label: `Quote ${position + 1}`,
    ...place(q),
    file_name: q.fileName,
    snippet: q.text,
    start: q.start,
    end: q.end,
    score: null,
    highlight_id: q.highlightId,
  }));
}

/** What `include` asks for to return a message's sources with it, in order. */
export const SOURCES_INCLUDE = {
  orderBy: { position: 'asc' },
  select: {
    kind: true,
    position: true,
    label: true,
    pdf_id: true,
    recording_id: true,
    start_ms: true,
    end_ms: true,
    source_file_id: true,
    line_start: true,
    line_end: true,
    file_name: true,
    page: true,
    snippet: true,
    start: true,
    end: true,
    score: true,
    highlight_id: true,
  },
} as const;
