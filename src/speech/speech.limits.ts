import { UserRateLimit } from '../ai/ai-limits';

/** What one dictation may be: five minutes of speech, which the page stops at by itself, in at most 10 MB (the page records at 48 kbit/s, so five minutes is under 2 MB; the room above that is for a browser that ignores the bitrate). */
export const MAX_DICTATION_MS = 5 * 60_000;
export const MAX_DICTATION_BYTES = 10 * 1024 * 1024;
/** A clip shorter than this holds no word. */
export const MIN_DICTATION_MS = 300;
export const MIN_DICTATION_BYTES = 512;
/** The page's clock and the recorder's differ by a little; a declared length this far over the limit is still the page stopping on time. */
export const DICTATION_SLACK_MS = 5_000;

/** Dictations for each person: 15 a minute and 120 an hour. Dictation is free on every plan, so these are its only limits. */
export const DICTATION_PER_MINUTE = new UserRateLimit(15, 60_000);
export const DICTATION_PER_HOUR = new UserRateLimit(120, 3_600_000);

/** The containers a browser's recorder produces, plus WAV, each with the bytes a real file of that kind starts with. The declared type alone is never trusted. */
const KINDS: {
  type: string;
  extension: string;
  matches: (b: Buffer) => boolean;
}[] = [
  {
    type: 'audio/webm',
    extension: 'webm',
    matches: (b) => b.readUInt32BE(0) === 0x1a45dfa3,
  },
  {
    type: 'audio/ogg',
    extension: 'ogg',
    matches: (b) => b.toString('latin1', 0, 4) === 'OggS',
  },
  {
    type: 'audio/mp4',
    extension: 'm4a',
    matches: (b) => b.toString('latin1', 4, 8) === 'ftyp',
  },
  {
    type: 'audio/wav',
    extension: 'wav',
    matches: (b) =>
      b.toString('latin1', 0, 4) === 'RIFF' &&
      b.toString('latin1', 8, 12) === 'WAVE',
  },
];
const ALIASES: Record<string, string> = {
  'audio/x-wav': 'audio/wav',
  'audio/wave': 'audio/wav',
  'audio/x-m4a': 'audio/mp4',
};

/** The kind of audio a clip is, when its declared type is one we take and its first bytes agree; null otherwise. */
export function audioKind(
  declared: string | undefined,
  bytes: Buffer,
): { type: string; extension: string } | null {
  const bare = (declared ?? '').split(';')[0].trim().toLowerCase();
  const type = ALIASES[bare] ?? bare;
  const kind = KINDS.find((k) => k.type === type);
  if (!kind || bytes.length < 12 || !kind.matches(bytes)) return null;
  return { type: kind.type, extension: kind.extension };
}
