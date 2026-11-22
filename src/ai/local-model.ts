/**
 * The local test model: scripted answers with no model call, so every state of the chat can be built and tested on a development machine without a key and without spending. It exists only outside production and only when chosen (`provider: "local"`). It streams its answer in small bursts with short pauses, like a model would, in Markdown with math and a citation, and says plainly that no model was called. Ported from TeXeR's local assistant, without its LaTeX editing script; the magic words are Axya's own, since TeXeR's script has none.
 *
 * Magic words in the question:
 *   [fail]   streams a little, then fails as a provider would part way through
 *   [stall]  streams a little, then sends nothing more until the request is stopped (or 30 seconds pass, then fails as timed out)
 *   [empty]  answers with nothing at all
 */

import {
  localArtifactAnswer,
  LOCAL_LEARNING_START,
} from './local-model-artifacts';
import { localFoundLines, type LocalFound } from './web/grounding-local';

/** The model id and name the local model reports. */
export const LOCAL_MODEL_ID = 'local-test-model';
export const LOCAL_MODEL_NAME = 'Local test model';

export interface LocalInput {
  question: string;
  /** How many earlier messages the model was given, and how many papers. */
  historyCount: number;
  pdfCount: number;
  /** How many sources were offered: with one, the answer cites [Source 1]; with two or more, [Source 1] and [Source 2]. */
  sourceCount?: number;
  /** What a grounded question found on the web and in the indexes (web/grounding-local.ts), cited in place of the plain citation lines; and what did not go to plan. */
  found?: LocalFound[];
  notices?: string[];
  /** Learning mode: an ordinary question is answered as a tutor's first reply, measuring before teaching (local-model-artifacts.ts). */
  learn?: boolean;
  /** The panels attached to the question, which the answer names, so attaching can be seen working without a provider. */
  panels?: {
    title: string;
    kind: string;
    version: number;
    selected: boolean;
  }[];
}

/** One line naming the panels the model was given, or nothing when there were none. */
export function panelLine(panels: LocalInput['panels']): string[] {
  if (!panels?.length) return [];
  const names = panels.map(
    (panel) =>
      `"${panel.title}" (${panel.kind}, version ${panel.version}${panel.selected ? ', a selected part' : ''})`,
  );
  const list =
    names.length === 1
      ? names[0]
      : `${names.slice(0, -1).join(', ')}${names.length > 2 ? ',' : ''} and ${names[names.length - 1]}`;
  return [
    `I was given ${panels.length === 1 ? '1 panel' : `${panels.length} panels`}: ${list}.`,
    '',
  ];
}

/** A scripted failure, shaped like a provider's so the chat handles it the same way. */
export class LocalModelFailure extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = 'LocalModelFailure';
  }
}

/** The lines that cite the offered sources, so the whole citation flow can be tried without a model: a sentence for Source 1, and one for Source 2 when there are two or more. With none, a plain chip that names no source. */
function citations(count: number): string[] {
  if (count <= 0)
    return [
      'A citation with no source behind it looks like this [Source 1].',
      '',
    ];
  const lines = [
    `I was offered ${count === 1 ? '1 passage' : `${count} passages`} from this chat's papers and recordings. The first passage is where this answer starts [Source 1].`,
  ];
  if (count >= 2) lines.push('', 'The second passage adds to it [Source 2].');
  return [...lines, ''];
}

export function localAnswer(input: LocalInput): string {
  const scripted = localArtifactAnswer(input.question);
  if (scripted) return [...panelLine(input.panels), scripted].join('\n');
  if (input.learn)
    return [...panelLine(input.panels), LOCAL_LEARNING_START].join('\n');
  const ask = input.question.trim().replace(/\s+/g, ' ');
  const quoted = ask.length > 160 ? `${ask.slice(0, 157)}...` : ask;
  return [
    `You asked: "${quoted}"`,
    '',
    `I can see ${input.historyCount === 1 ? '1 earlier message' : `${input.historyCount} earlier messages`} in this chat and ${input.pdfCount === 1 ? '1 paper' : `${input.pdfCount} papers`}.`,
    '',
    ...panelLine(input.panels),
    'Here is some math, so its rendering can be checked: the Gaussian integral $\\int_{-\\infty}^{\\infty} e^{-x^2}\\,dx = \\sqrt{\\pi}$, and on its own line',
    '',
    '$$\\sum_{n=1}^{\\infty} \\frac{1}{n^2} = \\frac{\\pi^2}{6}$$',
    '',
    ...(input.found?.length || input.notices?.length
      ? localFoundLines(input.found ?? [], input.sourceCount ?? 0)
      : citations(input.sourceCount ?? 0)),
    'A list looks like this:',
    '',
    '1. First point.',
    '2. Second point.',
    '',
    '_Local test model: no model was called._',
  ].join('\n');
}

const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });

const aborted = () =>
  Object.assign(new Error('The request was stopped.'), { name: 'AbortError' });

/** Streams the scripted answer through `onText`, a few words at a time. Throws an AbortError when `signal` aborts, and a `LocalModelFailure` when told to fail or when a stall runs out. */
export async function streamLocal(
  input: LocalInput,
  onText: (delta: string) => void,
  signal: AbortSignal,
  delayMs = 30,
): Promise<void> {
  const fail = /\[fail\]/i.test(input.question);
  const stall = /\[stall\]/i.test(input.question);
  if (/\[empty\]/i.test(input.question)) return;
  const words = localAnswer(input).match(/\S+\s*|\s+/g) ?? [];
  for (let i = 0; i < words.length; i += 3) {
    if (signal.aborted) throw aborted();
    onText(words.slice(i, i + 3).join(''));
    await pause(delayMs, signal);
    if (i >= 6 && fail)
      throw new LocalModelFailure(
        'The local test model failed on purpose, because the question said [fail].',
        'local_failure',
      );
    if (i >= 6 && stall) {
      await pause(30_000, signal);
      if (signal.aborted) throw aborted();
      throw new LocalModelFailure(
        'The local test model stalled on purpose, because the question said [stall], and then timed out.',
        'timeout',
      );
    }
  }
  if (signal.aborted) throw aborted();
}
