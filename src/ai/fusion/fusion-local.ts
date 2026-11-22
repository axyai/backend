/**
 * Fusion on the local test model: scripted drafting personas and a scripted final model, so every state of a fusion can be seen and tested without a provider and without spending. Nothing here calls a model. The personas draft the same question differently, in numbered claims, at different speeds; the final model reads the claims it was actually given and writes the fused answer with support marks, so the server's checks run on it as on a real one.
 *
 * Words in the question choose the script:
 *   [fusion-agree]  three drafts agree, step by step, on the alternating harmonic series
 *   [fusion-split]  the same, but one draft disagrees on a step (whether reordering the terms can change the sum), and the final model cites one claim that does not exist, which the server drops
 *   [fusion-fail]   one draft fails part way and one stalls until its time limit leaves it out, so only one draft survives
 * Any other question gets honest drafts about the question itself.
 */
import {
  LOCAL_MODEL_ID,
  LOCAL_MODEL_NAME,
  LocalModelFailure,
} from '../local-model';

export interface LocalPersona {
  id: string;
  name: string;
  /** Milliseconds between bursts of three words, so the lanes finish at different times. */
  pace: number;
}

export const LOCAL_PERSONAS: LocalPersona[] = [
  { id: 'local-fusion-careful', name: 'Local test: Careful', pace: 34 },
  { id: 'local-fusion-brief', name: 'Local test: Brief', pace: 22 },
  { id: 'local-fusion-skeptic', name: 'Local test: Skeptic', pace: 46 },
  { id: 'local-fusion-thorough', name: 'Local test: Thorough', pace: 40 },
];

/** The local final model, which is the single local test model. */
export const LOCAL_WRITER = { id: LOCAL_MODEL_ID, name: LOCAL_MODEL_NAME };

/** A local draft that runs past this is left out as slow; real drafts have their own, longer limit. */
export const LOCAL_DRAFT_TIMEOUT_MS = 6_000;

export type LocalScenario = 'agree' | 'split' | 'fail' | 'plain';

export function localScenario(question: string): LocalScenario {
  if (/\[fusion-split\]/i.test(question)) return 'split';
  if (/\[fusion-fail\]/i.test(question)) return 'fail';
  if (/\[fusion-agree\]/i.test(question)) return 'agree';
  return 'plain';
}

/** The steps the series scripts are made of; each persona states some of them, in its own order and words. */
type Step =
  | 'converge'
  | 'bound'
  | 'value'
  | 'absolute'
  | 'order'
  | 'order-wrong'
  | 'even';

const series: Record<
  string,
  {
    intro: string;
    steps: Step[];
    words: Partial<Record<Step, string>>;
    outro: string;
  }
> = {
  'local-fusion-careful': {
    intro:
      'The alternating harmonic series is $\\sum_{n\\ge 1} \\frac{(-1)^{n+1}}{n} = 1 - \\tfrac12 + \\tfrac13 - \\tfrac14 + \\cdots$. Step by step:',
    steps: ['converge', 'bound', 'value', 'absolute', 'order'],
    words: {
      converge:
        'It converges by the alternating series test: the terms $\\frac1n$ are positive, decrease, and tend to $0$.',
      bound:
        'The partial sums $S_n$ alternate around the limit, and the error after $n$ terms is at most the next term, $\\frac{1}{n+1}$.',
      value:
        'The sum is $\\ln 2$: the series $\\ln(1+x) = \\sum_{n\\ge1} \\frac{(-1)^{n+1}x^n}{n}$ converges at $x = 1$, so by Abel’s theorem its value there is $\\lim_{x\\to1^-}\\ln(1+x) = \\ln 2$.',
      absolute:
        'It does not converge absolutely: $\\sum \\frac1n$ is the harmonic series, which diverges. The convergence is conditional.',
      order:
        'Since it converges only conditionally, Riemann’s rearrangement theorem applies: its terms can be reordered to sum to any real number, or to diverge.',
    },
    outro: 'Local test model drafting as Careful: no model was called.',
  },
  'local-fusion-brief': {
    intro: 'Briefly:',
    steps: ['converge', 'value', 'absolute', 'order'],
    words: {
      converge: 'Converges (Leibniz test: $\\frac1n \\downarrow 0$).',
      value:
        'Sum $= \\ln 2$, from the series of $\\ln(1+x)$ at $x = 1$ (Abel).',
      absolute: 'Not absolutely convergent, since $\\sum \\frac1n = \\infty$.',
      order: 'So a rearrangement can change the sum (Riemann).',
    },
    outro: 'Local test model drafting as Brief: no model was called.',
  },
  'local-fusion-skeptic': {
    intro: 'Checking each step before trusting it:',
    steps: ['converge', 'absolute', 'order', 'value'],
    words: {
      converge:
        'The terms alternate in sign and $\\frac1n$ decreases to $0$, so the alternating series test gives convergence.',
      absolute:
        'The series of absolute values is $\\sum\\frac1n$, which diverges (compare $\\int_1^\\infty \\frac{dx}{x}$), so the convergence is only conditional.',
      order:
        'Conditional convergence means the order of the terms matters: by Riemann’s theorem a rearrangement can reach any sum.',
      'order-wrong':
        'Reordering the terms cannot change the sum, because the series converges.',
      value:
        'Its value is $\\ln 2$, from $\\ln(1+x)$’s power series at the edge of its interval, which Abel’s theorem allows.',
    },
    outro: 'Local test model drafting as Skeptic: no model was called.',
  },
  'local-fusion-thorough': {
    intro: 'A full account:',
    steps: ['converge', 'bound', 'value', 'even', 'absolute', 'order'],
    words: {
      converge:
        'By Leibniz’s criterion the series converges: the terms alternate and $\\frac1n \\to 0$ monotonically.',
      bound:
        'Consecutive partial sums bracket the limit, so $|S_n - S| \\le \\frac{1}{n+1}$.',
      value:
        'The limit is $\\ln 2$, by Abel’s theorem applied to $\\ln(1+x) = x - \\frac{x^2}{2} + \\frac{x^3}{3} - \\cdots$ at $x = 1$.',
      even: 'Directly: $S_{2n} = H_{2n} - H_n = \\sum_{k=n+1}^{2n} \\frac1k \\to \\int_1^2 \\frac{dx}{x} = \\ln 2$.',
      absolute:
        'Absolute convergence fails, because the harmonic series diverges.',
      order:
        'Hence Riemann’s rearrangement theorem: suitable reorderings converge to any prescribed sum.',
    },
    outro: 'Local test model drafting as Thorough: no model was called.',
  },
};

/** The steps a persona states in a scenario: the skeptic gets the order step wrong when the script is split. */
function stepsOf(persona: string, scenario: LocalScenario): Step[] {
  const steps = series[persona]?.steps ?? [];
  return scenario === 'split' && persona === 'local-fusion-skeptic'
    ? steps.map((step) => (step === 'order' ? 'order-wrong' : step))
    : steps;
}

export interface LocalDraftInput {
  question: string;
  historyCount: number;
  pdfCount: number;
  sourceCount: number;
}

/** A persona's whole draft for the question. */
export function localDraft(persona: string, input: LocalDraftInput): string {
  const scenario = localScenario(input.question);
  const script = series[persona] ?? series['local-fusion-careful'];
  if (scenario !== 'plain') {
    const steps = stepsOf(
      persona in series ? persona : 'local-fusion-careful',
      scenario,
    );
    return [
      script.intro,
      '',
      ...steps.map((step, index) => `${index + 1}. ${script.words[step]}`),
      '',
      `_${script.outro}_`,
    ].join('\n');
  }
  const ask = input.question.trim().replace(/\s+/g, ' ');
  const quoted = ask.length > 160 ? `${ask.slice(0, 157)}...` : ask;
  const name =
    LOCAL_PERSONAS.find((p) => p.id === persona)?.name ?? 'Local test';
  const seen = `${input.historyCount === 1 ? '1 earlier message' : `${input.historyCount} earlier messages`} and ${input.pdfCount === 1 ? '1 paper' : `${input.pdfCount} papers`}`;
  const lines =
    persona === 'local-fusion-brief'
      ? [
          `Question: "${quoted}".`,
          `Context: ${seen}.`,
          input.sourceCount
            ? 'Starts from the first passage [Source 1].'
            : 'No passages offered.',
          `${name}, scripted.`,
        ]
      : persona === 'local-fusion-skeptic'
        ? [
            `The question, as I read it: "${quoted}".`,
            `What I was given: ${seen}.`,
            input.sourceCount
              ? 'The first passage offered is where an answer would begin [Source 1].'
              : 'No passage from a paper was offered, so nothing here is grounded in one.',
            `I am ${name}, a script, so none of this is a model’s judgement.`,
          ]
        : [
            `You asked: "${quoted}".`,
            `I can see ${seen}.`,
            input.sourceCount
              ? 'The first passage I was offered is where an answer would start [Source 1].'
              : 'No passages from papers were offered for this question.',
            `This is ${name} drafting: no model was called.`,
          ];
  return lines.map((line, index) => `${index + 1}. ${line}`).join('\n');
}

/** How a persona's draft goes wrong in a scenario: the brief one fails and the skeptic stalls when the script says fail. */
export function localDraftFault(
  persona: string,
  question: string,
): 'fail' | 'stall' | null {
  if (localScenario(question) !== 'fail') return null;
  if (persona === 'local-fusion-brief') return 'fail';
  if (persona === 'local-fusion-skeptic') return 'stall';
  return null;
}

export interface LocalDraftGiven {
  label: string;
  persona: string;
  /** Claims the final model was given from this draft. */
  offered: number;
}

/** The scripted final model's answer from the drafts it was actually given: each step it states carries the support of the drafts that made it, by their real claim numbers; in the split script one side's disagreement is written out, and one mark names a claim that does not exist, for the server to drop. */
export function localFusedAnswer(
  question: string,
  drafts: LocalDraftGiven[],
  sourceCount: number,
): string {
  const scenario = localScenario(question);
  const refsFor = (match: (step: Step, persona: string) => boolean) =>
    drafts.flatMap((draft) => {
      if (scenario === 'plain') return [];
      const steps = stepsOf(draft.persona, scenario);
      return steps.flatMap((step, index) =>
        match(step, draft.persona) && index + 1 <= draft.offered
          ? [`${draft.label}${index + 1}`]
          : [],
      );
    });
  const mark = (refs: string[]) =>
    `[Support: ${refs.length ? refs.join(', ') : 'none'}]`;
  const tail = [
    ...(sourceCount > 0
      ? ['', `The papers offered start from the first passage [Source 1].`]
      : []),
    '',
    '_Local test model: no model was called; the drafts above were fused by a script._',
  ];
  if (scenario === 'plain') {
    const plainRefs = (n: number) =>
      drafts
        .filter((draft) => draft.offered >= n)
        .map((draft) => `${draft.label}${n}`);
    const ask = question.trim().replace(/\s+/g, ' ');
    const quoted = ask.length > 120 ? `${ask.slice(0, 117)}...` : ask;
    return [
      'This answer was fused from the local test model’s scripted drafts, so a fusion can be seen without a provider.',
      '',
      `1. The question was "${quoted}". ${mark(plainRefs(1))}`,
      `2. Each draft says what it was given: the earlier messages and the papers in this chat. ${mark(plainRefs(2))}`,
      `3. Each draft says whether a passage from a paper was offered${sourceCount ? ' [Source 1]' : ''}. ${mark(plainRefs(3))}`,
      `4. None of this is a model’s judgement; each line comes from a script. ${mark([])}`,
      ...tail,
    ].join('\n');
  }
  const is = (wanted: Step) => (step: Step) => step === wanted;
  const lines = [
    'The alternating harmonic series $1 - \\tfrac12 + \\tfrac13 - \\tfrac14 + \\cdots$ converges, its sum is $\\ln 2$, and the convergence is only conditional.',
    '',
    `1. It converges by the alternating series test: the terms $\\frac1n$ decrease to $0$. ${mark(refsFor(is('converge')))}`,
    `2. Its sum is $\\ln 2$. The power series $\\ln(1+x) = \\sum_{n\\ge1} \\frac{(-1)^{n+1}x^n}{n}$ converges at $x = 1$, and Abel’s theorem says its value there is the limit $\\ln 2$. ${mark(refsFor(is('value')))}`,
    `3. The partial sums close in on $\\ln 2$ from alternate sides, so stopping after $n$ terms is off by at most $\\frac{1}{n+1}$. ${mark([...refsFor(is('bound')), ...(scenario === 'split' ? [`${drafts[drafts.length - 1]?.label ?? 'C'}9`] : [])])}`,
    `4. The convergence is only conditional: the absolute values form the harmonic series, which diverges. ${mark(refsFor(is('absolute')))}`,
  ];
  const right = refsFor(is('order'));
  const wrong = refsFor(is('order-wrong'));
  if (scenario === 'split' && wrong.length && right.length)
    lines.push(
      '',
      '```disagreement',
      'On: whether reordering the terms can change the sum',
      `${right.join(', ')}: A rearrangement can change the sum, because the convergence is only conditional (Riemann’s rearrangement theorem).`,
      `${wrong.join(', ')}: Reordering cannot change the sum, because the series converges.`,
      `Sided with: ${right.join(', ')}`,
      'Why: Reordering keeps the sum only for absolutely convergent series. This series converges conditionally, so Riemann’s theorem applies: rearranged, the same terms can sum to any real number.',
      '```',
      '',
      `5. So the order of the terms matters: rearranged, the same terms can be made to sum to any real number. ${mark(right)}`,
    );
  else
    lines.push(
      `5. So the order of the terms matters: by Riemann’s rearrangement theorem, the same terms can be reordered to sum to any real number. ${mark(right)}`,
    );
  return [...lines, ...tail].join('\n');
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

/** Streams scripted text a few words at a time. `fault` fails part way, or stalls until the signal aborts (a fusion's time limit, or Stop). */
export async function streamScripted(
  text: string,
  onText: (delta: string) => void,
  signal: AbortSignal,
  pace: number,
  fault: 'fail' | 'stall' | null = null,
): Promise<void> {
  const words = text.match(/\S+\s*|\s+/g) ?? [];
  for (let i = 0; i < words.length; i += 3) {
    if (signal.aborted) throw aborted();
    onText(words.slice(i, i + 3).join(''));
    await pause(pace, signal);
    if (i >= 9 && fault === 'fail')
      throw new LocalModelFailure(
        'The local test model failed on purpose, because the question said [fusion-fail].',
        'local_failure',
      );
    if (i >= 9 && fault === 'stall') {
      await new Promise<void>((resolve) => {
        if (signal.aborted) return resolve();
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
      throw aborted();
    }
  }
  if (signal.aborted) throw aborted();
}
