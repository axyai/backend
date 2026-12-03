/**
 * From what a speech service returns for one piece of a recording to the transcript as it is kept: timed paragraphs (recording_passages) of about half a minute of speech, each holding its sentences with their own times, so the player follows playback sentence by sentence and a citation lands on the half minute something was said in. Pure, so every rule is unit tested. A service that returns no times for a piece has its words spread over the piece by the length of each sentence, so its times are estimates within the piece (shorter pieces, RECORDING_PIECE_SECONDS, make them closer).
 */
import { sentenceRanges } from '../../ai/retrieval';

/** One stretch of speech as the service returns it, with its times inside the whole recording. */
export interface SpokenSegment {
  startMs: number;
  endMs: number;
  text: string;
  /** Who is speaking, when the service tells speakers apart; never made up here. */
  speaker?: string | null;
}

/** One sentence of a passage as it is stored: start, end, text. A type rather than an interface, so it is JSON to Prisma as it stands. */
export type StoredSentence = { s: number; e: number; t: string };

export interface BuiltPassage {
  start_ms: number;
  end_ms: number;
  text: string;
  speaker: string | null;
  sentences: StoredSentence[];
  word_count: number;
}

/** A passage closes at a sentence end once it has this many words, at a pause once it has the least, and always at the most. */
export const PASSAGE_TARGET_WORDS = 70;
export const PASSAGE_MIN_WORDS = 25;
export const PASSAGE_MAX_WORDS = 120;
/** A silence this long between two stretches of speech is a pause. */
export const PAUSE_MS = 2_000;
/** A stretch longer than this is cut into its sentences, each given its share of the stretch's time. */
const LONG_SEGMENT_WORDS = 40;

const countWords = (text: string) => (text.match(/\S+/g) ?? []).length;
const endsSentence = (text: string) => /[.!?]["')\]’”]*$/.test(text.trim());

/** A speaker as the page names them: the service's own name when it gave one, "Speaker 2" for a bare number or a code such as SPEAKER_01 (counted from 1). Null when the service said nothing. */
export function speakerLabel(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0)
    return `Speaker ${value + 1}`;
  if (typeof value !== 'string') return null;
  const code = /^(?:speaker[_\s-]*)?(\d{1,3})$/i.exec(value.trim());
  if (code) return `Speaker ${Number(code[1]) + 1}`;
  return value.trim().slice(0, 80) || null;
}

/** Text spread over a stretch of time by the length of its sentences, for a service that returned words without times, and for a long stretch that holds several sentences. */
export function spreadText(
  text: string,
  startMs: number,
  endMs: number,
  speaker: string | null = null,
): SpokenSegment[] {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const parts = sentenceRanges(clean)
    .map(([from, to]) => clean.slice(from, to).trim())
    .filter(Boolean);
  const total = parts.reduce((sum, part) => sum + part.length, 0) || 1;
  const span = Math.max(0, endMs - startMs);
  const out: SpokenSegment[] = [];
  let used = 0;
  for (const part of parts) {
    const from = startMs + Math.round((used / total) * span);
    used += part.length;
    const to = startMs + Math.round((used / total) * span);
    out.push({ startMs: from, endMs: Math.max(from, to), text: part, speaker });
  }
  return out;
}

/** The service's segments for one piece, made safe: inside the piece, in order, never overlapping backwards, empty ones dropped, long ones cut into sentences. */
export function tidySegments(
  segments: readonly SpokenSegment[],
  pieceStartMs: number,
  pieceEndMs: number,
): SpokenSegment[] {
  const clamp = (ms: number) =>
    Math.min(pieceEndMs, Math.max(pieceStartMs, Math.round(ms)));
  const ordered = [...segments]
    .filter((s) => typeof s.text === 'string' && s.text.trim())
    .map((s) => ({
      startMs: clamp(Number.isFinite(s.startMs) ? s.startMs : pieceStartMs),
      endMs: clamp(Number.isFinite(s.endMs) ? s.endMs : pieceEndMs),
      text: s.text.replace(/\s+/g, ' ').trim(),
      speaker: s.speaker ?? null,
    }))
    .sort((a, b) => a.startMs - b.startMs);
  const out: SpokenSegment[] = [];
  let last = pieceStartMs;
  for (const segment of ordered) {
    const startMs = Math.max(last, segment.startMs);
    const endMs = Math.max(startMs, segment.endMs);
    last = startMs;
    if (countWords(segment.text) > LONG_SEGMENT_WORDS)
      out.push(...spreadText(segment.text, startMs, endMs, segment.speaker));
    else out.push({ ...segment, startMs, endMs });
  }
  return out;
}

/**
 * One piece's speech as passages. A passage is one speaker's, closes at a sentence end once it has about PASSAGE_TARGET_WORDS words, at a pause once it has PASSAGE_MIN_WORDS, and always at PASSAGE_MAX_WORDS. A piece's last passage is closed with the piece, so the passages of a piece never change once it is done and the next piece only adds to them.
 */
export function buildPassages(
  segments: readonly SpokenSegment[],
  pieceStartMs: number,
  pieceEndMs: number,
): BuiltPassage[] {
  const passages: BuiltPassage[] = [];
  let open: SpokenSegment[] = [];
  let words = 0;
  const close = () => {
    if (open.length === 0) return;
    passages.push({
      start_ms: open[0].startMs,
      end_ms: Math.max(open[0].startMs, open[open.length - 1].endMs),
      text: open.map((s) => s.text).join(' '),
      speaker: speakerLabel(open[0].speaker),
      sentences: open.map((s) => ({ s: s.startMs, e: s.endMs, t: s.text })),
      word_count: words,
    });
    open = [];
    words = 0;
  };
  for (const segment of tidySegments(segments, pieceStartMs, pieceEndMs)) {
    const previous = open[open.length - 1];
    if (previous) {
      const paused = segment.startMs - previous.endMs >= PAUSE_MS;
      const changed =
        speakerLabel(segment.speaker) !== speakerLabel(previous.speaker);
      const count = countWords(segment.text);
      if (
        changed ||
        (paused && words >= PASSAGE_MIN_WORDS) ||
        (words >= PASSAGE_TARGET_WORDS && endsSentence(previous.text)) ||
        words + count > PASSAGE_MAX_WORDS
      )
        close();
    }
    open.push(segment);
    words += countWords(segment.text);
  }
  close();
  return passages;
}

/** What the speech service answered for a piece, as the worker reads it: segments with times in seconds from the start of the recording, or only the words. */
export interface ServiceTranscript {
  text?: unknown;
  segments?: unknown;
  language?: unknown;
}

/** The service's answer as segments in milliseconds; when it gave no usable times, its words spread over the piece. `timed` says which. */
export function segmentsOf(
  answer: ServiceTranscript,
  pieceStartMs: number,
  pieceEndMs: number,
): { segments: SpokenSegment[]; timed: boolean } {
  const raw = Array.isArray(answer.segments) ? answer.segments : [];
  const segments: SpokenSegment[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const s = entry as Record<string, unknown>;
    if (typeof s.text !== 'string' || !s.text.trim()) continue;
    if (typeof s.start !== 'number' || typeof s.end !== 'number') continue;
    if (!Number.isFinite(s.start) || !Number.isFinite(s.end)) continue;
    segments.push({
      startMs: Math.round(s.start * 1000),
      endMs: Math.round(s.end * 1000),
      text: s.text,
      speaker:
        typeof s.speaker === 'string' || typeof s.speaker === 'number'
          ? String(s.speaker)
          : null,
    });
  }
  if (segments.length) return { segments, timed: true };
  const text = typeof answer.text === 'string' ? answer.text : '';
  return { segments: spreadText(text, pieceStartMs, pieceEndMs), timed: false };
}
