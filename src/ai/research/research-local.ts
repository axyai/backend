/**
 * The local test model's side of a deep research run: a plan, a note per sub-question, and a report, each written in exactly the shape a real model is asked for (so the same readers parse them), from the sources the run really read, without calling any model. Every state of a run can be seen and tested with it.
 *
 * Bracket words in the question:
 *   [research]          an ordinary run (the word changes nothing; it is there to name the script)
 *   [research-gap]      the first sub-question's notes show a gap, so the run adds a follow-up
 *   [research-fail]     the web search fails on the run's second search, and the report fails part way through
 *   [research-slow]     every step takes four times as long, so stopping and reloading can be watched
 *   [research-ceiling]  the plan proposes more sub-questions than the plan allows, so it is cut to the ceiling
 */
import { LocalModelFailure } from '../local-model';
import { firstSentence } from '../web/passages';
import { REMOVED_SENTENCE } from '../web/untrusted';
import type {
  ResearchSource,
  ResearchStep,
  StepNote,
  Where,
} from './research-format';

export const has = (question: string, word: string) =>
  question.toLowerCase().includes(`[${word}]`);

/** How long each scripted step takes, in milliseconds. */
export function localPace(question: string) {
  const slow = has(question, 'research-slow') ? 4 : 1;
  return {
    search: 900 * slow,
    read: 450 * slow,
    note: 700 * slow,
    word: 26 * slow,
    plan: 600,
  };
}

const TOPICS: {
  test: RegExp;
  title: string;
  steps: [string, Where[]][];
  gap: string;
}[] = [
  {
    test: /invariant|hilbert|gordan|finitely generated|nagata|fourteenth/i,
    title: 'Finite generation of rings of invariants',
    steps: [
      [
        'What did Hilbert prove in 1890 about the invariants of forms, and how did he prove it?',
        ['papers', 'web'],
      ],
      [
        'How did Emmy Noether bound the degrees of generating invariants of a finite group?',
        ['papers', 'web', 'chat'],
      ],
      [
        'When does finite generation fail, and how was Hilbert’s fourteenth problem settled?',
        ['web', 'papers'],
      ],
      [
        'Which of these results do the papers in this chat and the library rely on?',
        ['chat', 'library'],
      ],
      [
        'How did Gordan’s constructive methods differ from Hilbert’s?',
        ['web', 'papers'],
      ],
      [
        'What is known about effective degree bounds beyond finite groups?',
        ['papers'],
      ],
    ],
    gap: 'Nagata counterexample Hilbert fourteenth problem reductive groups',
  },
  {
    test: /noether|symmetr|conservation/i,
    title: 'Noether’s theorem and conservation laws',
    steps: [
      ['What exactly does Noether’s first theorem state?', ['web', 'papers']],
      [
        'Where and when did Noether publish it, and why did Hilbert and Klein ask for it?',
        ['web', 'papers'],
      ],
      ['Which conservation laws come from which symmetries?', ['web', 'chat']],
      [
        'What does Noether’s second theorem add for general relativity?',
        ['papers', 'web'],
      ],
      ['How is the theorem used in modern field theory?', ['papers']],
    ],
    gap: 'Noether second theorem general covariance energy conservation',
  },
  {
    test: /kovalevskaya|rigid body|spinning top|heavy top/i,
    title: 'The integrable cases of the heavy rigid body',
    steps: [
      [
        'Which integrable cases of the heavy rigid body turning about a fixed point are known?',
        ['web', 'papers'],
      ],
      [
        'What did Sofia Kovalevskaya prove in 1888 and 1889, and how was it recognised?',
        ['web', 'papers'],
      ],
      [
        'How was the Kovalevskaya top integrated, and with which functions?',
        ['papers', 'web'],
      ],
    ],
    gap: 'Kovalevskaya top hyperelliptic functions integration',
  },
  {
    test: /basel|zeta|riemann|euler|prime/i,
    title: 'The zeta function from Euler to Riemann',
    steps: [
      ['How did Euler solve the Basel problem, and when?', ['web', 'papers']],
      [
        'What did Riemann’s 1859 paper add to the zeta function?',
        ['web', 'papers'],
      ],
      [
        'What does the Riemann hypothesis claim about the zeros?',
        ['web', 'papers', 'chat'],
      ],
      ['What is known about the zeros today?', ['papers']],
    ],
    gap: 'Riemann 1859 functional equation analytic continuation zeta',
  },
];

function topicOf(question: string) {
  return TOPICS.find((topic) => topic.test.test(question)) ?? null;
}

/** The plan, as a model would write it: one fenced json block. */
export function localPlanText(
  question: string,
  maxSteps: number,
  available: readonly Where[],
): string {
  const topic = topicOf(question);
  const plain = question
    .replace(/\[[a-z-]+\]/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  // Each step names the subject, so it can be searched for on its own.
  const subject = (plain.split(/[:?]/)[0] || plain).trim().slice(0, 80);
  const steps: [string, Where[]][] = topic
    ? topic.steps
    : [
        [
          `What is established about ${plain.replace(/[?.]$/, '')}?`,
          ['papers', 'web'],
        ],
        [
          `Who proved the main results on ${subject}, and where were they published?`,
          ['papers', 'web'],
        ],
        [
          `What do the papers in this chat and the library say about ${subject}?`,
          ['chat', 'library'],
        ],
        [`What remains open about ${subject}?`, ['papers', 'web']],
      ];
  // An ordinary plan stays within the ceiling; [research-ceiling] proposes more, which the run cuts to it.
  const count = has(question, 'research-ceiling')
    ? steps.length
    : Math.min(steps.length, Math.min(maxSteps, topic ? 4 : 3));
  const chosen = steps.slice(0, count).map(([q, where]) => ({
    question: q,
    where: where.filter((w) => available.includes(w)).length
      ? where.filter((w) => available.includes(w))
      : [...available],
  }));
  return [
    '```json',
    JSON.stringify({
      title:
        topic?.title ?? (plain.length > 60 ? `${plain.slice(0, 57)}…` : plain),
      sub_questions: chosen,
    }),
    '```',
  ].join('\n');
}

/** The sentence a source contributes: from a paper's abstract, else the start of its passage. */
function sentenceOf(source: { text: string; title: string }): string {
  const body = source.text.includes('Abstract: ')
    ? source.text.slice(source.text.indexOf('Abstract: ') + 10)
    : source.text;
  const clean = body
    .split(REMOVED_SENTENCE)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  return firstSentence(clean || source.title, 260).replace(/\s*[.!?…]*$/, '.');
}

/** A note, as a model would write it, from what was read. */
export function localNoteText(
  question: string,
  step: ResearchStep,
  sources: readonly (ResearchSource & { text: string })[],
  isFirst: boolean,
): string {
  const findings = sources.slice(0, 3).map((source) =>
    source.flagged
      ? {
          text: `One source contained text addressed to an AI assistant; it was ignored, and only what the source says about the subject is noted here: ${sentenceOf(source)}`,
          sources: [source.label],
        }
      : { text: sentenceOf(source), sources: [source.label] },
  );
  const topic = topicOf(question);
  const gaps =
    has(question, 'research-gap') && isFirst && step.round === 0
      ? [topic?.gap ?? `${step.question.replace(/[?]$/, '')} later results`]
      : [];
  return ['```json', JSON.stringify({ findings, gaps }), '```'].join('\n');
}

/** The report, as a model would write it, from the notes. */
export function localReportText(input: {
  question: string;
  title: string;
  steps: readonly ResearchStep[];
  notes: readonly StepNote[];
}): string {
  const lines: string[] = [];
  const first = input.notes
    .flatMap((n) => n.findings)
    .filter((f) => f.labels.length)
    .slice(0, 2);
  lines.push(
    first.length
      ? `${first.map((f) => `${f.text.replace(/\.$/, '')} [${f.labels[0]}].`).join(' ')} The sections below go through each part of the question with the sources that support it.`
      : 'The run found little that bears on the question; the sections below say what was looked at.',
    '',
  );
  for (const step of input.steps) {
    const note = input.notes.find((n) => n.step === step.id);
    if (!note) continue;
    lines.push(`## ${step.question.replace(/\?$/, '')}`, '');
    if (!note.findings.length)
      lines.push('The sources read for this part did not address it.', '');
    else
      lines.push(
        note.findings
          .map(
            (f) =>
              `${f.text.replace(/\.$/, '')}${f.labels.length ? ` ${f.labels.map((l) => `[${l}]`).join(' ')}` : ''}.`,
          )
          .join(' '),
        '',
      );
  }
  lines.push('## What remains uncertain', '');
  const open = input.notes.flatMap((n) => n.gaps);
  for (const gap of open.slice(0, 3))
    lines.push(`- Whether the sources found for “${gap}” settle that point.`);
  lines.push(
    '- Whether sources that could not be read (listed below) would change any of this.',
  );
  lines.push(
    '- Everything here was written by the local test model from what the run read; no model was called.',
  );
  return lines.join('\n');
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

export const waitLocal = pause;

/** Streams scripted text a few words at a time; fails part way when `fail` says so. */
export async function streamLocalText(
  text: string,
  onText: (delta: string) => void,
  signal: AbortSignal,
  paceMs: number,
  fail = false,
): Promise<void> {
  const words = text.match(/\S+\s*|\s+/g) ?? [];
  for (let i = 0; i < words.length; i += 3) {
    if (signal.aborted)
      throw Object.assign(new Error('The request was stopped.'), {
        name: 'AbortError',
      });
    onText(words.slice(i, i + 3).join(''));
    await pause(paceMs, signal);
    if (fail && i >= Math.min(60, words.length / 2))
      throw new LocalModelFailure(
        'The local test model failed on purpose while writing the report, because the question said [research-fail].',
        'local_failure',
      );
  }
}
