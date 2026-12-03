/**
 * The test transcriber: a scripted transcript with no speech service called, so dictation can be built and tried on a development machine without a provider, as the local test model does for the chat. It never hears the audio: the words depend only on how long the clip is, about one sentence for every four seconds, and the first sentence says what it is. It exists only outside production (speech.service.ts decides, and this refuses on its own as well).
 */

/** What the answer's `transcriber` field says when these words are scripted. */
export const TEST_TRANSCRIBER = 'test';

/** Plain words, as dictated mathematics should arrive: the model reads them, nothing is half-converted to TeX. */
const SCRIPT = [
  'No speech service is set up here, so these words are scripted.',
  'Let f be continuous on the closed interval from a to b.',
  'Show that f is bounded and that it attains its maximum.',
  'Then say where the proof uses compactness.',
  'Does the same hold on an open interval?',
  'Give a counterexample if it does not.',
  'Next, state the intermediate value theorem in the same notation.',
  'Prove it from the least upper bound property.',
];

const SECONDS_A_SENTENCE = 4;

export function testTranscript(
  durationMs: number,
  production = process.env.NODE_ENV === 'production',
): { text: string; language: string } {
  if (production)
    throw new Error('The test transcriber does not exist in production.');
  const seconds = Math.max(1, Math.round(durationMs / 1000));
  const sentences = [`Test transcript of a ${seconds} second recording.`];
  const more = Math.floor(seconds / SECONDS_A_SENTENCE);
  for (let i = 0; i < more; i++) sentences.push(SCRIPT[i % SCRIPT.length]);
  return { text: sentences.join(' '), language: 'en' };
}

/** A length for a clip that came without one: the page records at about 6 kB a second. */
export const durationFromBytes = (bytes: number) =>
  Math.round((bytes / 6000) * 1000);
