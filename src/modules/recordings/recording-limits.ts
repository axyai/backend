/**
 * What a recording may be, in one place: the kinds of file taken, how each one starts (the declared type alone is never trusted), how long and how large, and how it is cut into pieces for transcription. Pure, so the service, the worker, and the tests read the same rules. The plan decides the rest: the largest file (`upload_bytes`), the audio recordings in a month, and the seconds of video (common/plan-limits.ts).
 */

export type RecordingKind = 'audio' | 'video';
export type RecordingSource = 'recorded' | 'upload';
export type RecordingStatus =
  'uploading' | 'queued' | 'transcribing' | 'ready' | 'failed';
export type StillsStatus = 'none' | 'pending' | 'ready' | 'unavailable';

/** A recording is at least a second and at most eight hours, whatever the plan. */
export const MIN_RECORDING_MS = 1_000;
export const MAX_RECORDING_MS = 8 * 3_600_000;
/** The page's clock and the file's own differ a little; a length this far over a limit is still the page stopping on time. */
export const DURATION_SLACK_MS = 5_000;
export const MAX_TITLE = 200;
/** Loudness points kept for the player's waveform. */
export const MAX_PEAKS = 1_000;

/** How long one piece is: five minutes unless RECORDING_PIECE_SECONDS says otherwise (one to fifteen minutes). A piece is one request to the speech service, so it bounds what a failure loses and how often progress moves. */
export function pieceMs(env: NodeJS.ProcessEnv = process.env): number {
  const seconds = Number(env.RECORDING_PIECE_SECONDS);
  return Number.isFinite(seconds) && seconds >= 60 && seconds <= 900
    ? Math.round(seconds) * 1000
    : 300_000;
}
/** A last piece shorter than this joins the one before it. */
export const SHORT_TAIL_MS = 15_000;
/** A cut the service proposes (a pause in the speech) is used when it is this close to where a piece would end anyway. */
export const CUT_REACH_MS = 20_000;

interface Family {
  /** The container, as the first bytes say. */
  container: 'webm' | 'ogg' | 'mp4' | 'wav' | 'mp3' | 'flac';
  matches: (b: Buffer) => boolean;
}

const ascii = (b: Buffer, from: number, to: number) =>
  b.toString('latin1', from, to);

const FAMILIES: Family[] = [
  { container: 'webm', matches: (b) => b.readUInt32BE(0) === 0x1a45dfa3 },
  { container: 'ogg', matches: (b) => ascii(b, 0, 4) === 'OggS' },
  {
    container: 'mp4',
    // An MP4, M4A, or QuickTime file starts with a box whose name is one of these.
    matches: (b) =>
      ['ftyp', 'moov', 'mdat', 'free', 'wide', 'skip'].includes(ascii(b, 4, 8)),
  },
  {
    container: 'wav',
    matches: (b) => ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 12) === 'WAVE',
  },
  { container: 'flac', matches: (b) => ascii(b, 0, 4) === 'fLaC' },
  {
    container: 'mp3',
    // An ID3 tag, or the eleven set bits every MPEG audio frame starts with.
    matches: (b) =>
      ascii(b, 0, 3) === 'ID3' || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0),
  },
];

/** Each media type taken, with the kind of recording it is, the container its bytes must be, and its file extension. */
const TYPES: Record<
  string,
  { kind: RecordingKind; container: Family['container']; extension: string }
> = {
  'audio/webm': { kind: 'audio', container: 'webm', extension: 'webm' },
  'audio/ogg': { kind: 'audio', container: 'ogg', extension: 'ogg' },
  'audio/mp4': { kind: 'audio', container: 'mp4', extension: 'm4a' },
  'audio/mpeg': { kind: 'audio', container: 'mp3', extension: 'mp3' },
  'audio/wav': { kind: 'audio', container: 'wav', extension: 'wav' },
  'audio/flac': { kind: 'audio', container: 'flac', extension: 'flac' },
  'video/mp4': { kind: 'video', container: 'mp4', extension: 'mp4' },
  'video/webm': { kind: 'video', container: 'webm', extension: 'webm' },
  'video/quicktime': { kind: 'video', container: 'mp4', extension: 'mov' },
  'video/x-matroska': { kind: 'video', container: 'webm', extension: 'mkv' },
};

const ALIASES: Record<string, string> = {
  'audio/x-wav': 'audio/wav',
  'audio/wave': 'audio/wav',
  'audio/x-m4a': 'audio/mp4',
  'audio/m4a': 'audio/mp4',
  'audio/aac': 'audio/mp4',
  'audio/mp3': 'audio/mpeg',
  'audio/x-flac': 'audio/flac',
  'audio/opus': 'audio/ogg',
  'video/x-m4v': 'video/mp4',
};

/** The sentence for a file that is not one of the kinds taken. */
export const NOT_MEDIA =
  'Axya transcribes audio (WebM, Ogg, M4A, MP3, WAV, FLAC) and video (MP4, WebM, MOV, MKV)';

/** The media type as it is kept: without parameters, lower-cased, an alias turned into its own name. Null for a type that is not taken. */
export function mediaType(
  declared: string | undefined,
): { type: string; kind: RecordingKind; extension: string } | null {
  const bare = (declared ?? '').split(';')[0].trim().toLowerCase();
  const type = ALIASES[bare] ?? bare;
  const known = TYPES[type];
  return known ? { type, kind: known.kind, extension: known.extension } : null;
}

/** Whether a file's first bytes are the container its declared type says. */
export function bytesMatch(type: string, bytes: Buffer): boolean {
  const known = TYPES[type];
  if (!known || bytes.length < 12) return false;
  const family = FAMILIES.find((f) => f.container === known.container);
  return Boolean(family?.matches(bytes));
}

/** The pieces a recording of this length is transcribed in, in order, as [start, end) in milliseconds. `cuts` are pauses the service found; a piece ends at the pause nearest to where it would end anyway, when one is within reach, so no word is cut in two. A short last piece joins the one before it. */
export function planPieces(
  durationMs: number,
  piece = pieceMs(),
  cuts: readonly number[] = [],
): Array<{ start_ms: number; end_ms: number }> {
  const total = Math.max(0, Math.round(durationMs));
  if (total === 0) return [];
  const sorted = [...cuts]
    .filter((c) => Number.isFinite(c) && c > 0 && c < total)
    .sort((a, b) => a - b);
  const bounds = [0];
  for (;;) {
    const last = bounds[bounds.length - 1];
    const nominal = last + piece;
    if (nominal >= total - SHORT_TAIL_MS) break;
    let at = nominal;
    let reach = CUT_REACH_MS + 1;
    for (const cut of sorted) {
      const away = Math.abs(cut - nominal);
      if (away < reach && cut > last + piece / 2) {
        reach = away;
        at = Math.round(cut);
      }
    }
    bounds.push(at);
  }
  bounds.push(total);
  return bounds
    .slice(0, -1)
    .map((start, index) => ({ start_ms: start, end_ms: bounds[index + 1] }));
}

/** A title from a file's name: without its extension, underscores and dashes as spaces, trimmed to the most a title holds. */
export function titleFromFileName(fileName: string): string {
  const base = fileName
    .replace(/\.[A-Za-z0-9]{1,5}$/, '')
    .replace(/[_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return (base || 'Recording').slice(0, MAX_TITLE);
}

/** Loudness points as they are kept: numbers from 0 to 1, at most MAX_PEAKS of them (reduced by maximum), or null when none were sent. */
export function cleanPeaks(value: unknown): number[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const numbers = value
    .slice(0, 20_000)
    .map((n) => (typeof n === 'number' && Number.isFinite(n) ? n : 0))
    .map((n) => Math.min(1, Math.max(0, n)));
  if (numbers.length <= MAX_PEAKS)
    return numbers.map((n) => Math.round(n * 1000) / 1000);
  const out: number[] = [];
  const per = numbers.length / MAX_PEAKS;
  for (let i = 0; i < MAX_PEAKS; i++) {
    let peak = 0;
    const from = Math.floor(i * per);
    const to = Math.max(from + 1, Math.floor((i + 1) * per));
    for (let j = from; j < Math.min(numbers.length, to); j++)
      peak = Math.max(peak, numbers[j]);
    out.push(Math.round(peak * 1000) / 1000);
  }
  return out;
}

/** "14 minutes", "1 hour 5 minutes", "40 seconds": a length in words. */
export function lengthInWords(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} ${seconds === 1 ? 'second' : 'seconds'}`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return `${hours} ${hours === 1 ? 'hour' : 'hours'}${rest ? ` ${rest} ${rest === 1 ? 'minute' : 'minutes'}` : ''}`;
}
