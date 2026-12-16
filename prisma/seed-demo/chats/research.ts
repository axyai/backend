/**
 * The tester's deep research run on gaps between primes, as the research service stores a finished one (src/ai/research/research-format.ts): the report, then one `research` block with the plan, what was read for each sub-question, the notes, and how the run ended. The sources are six real papers with their DOIs and arXiv ids, read through their abstracts as the run reads index results; the report says only what those abstracts support, and its last section lists what stays open. Pure: the block is written from the times the world gives the question and the reply.
 */
import {
  researchCeilings,
  researchMessages,
} from '../../../src/ai/research/research-limits';
import {
  uncertainOf,
  withResearch,
  type ResearchRecord,
  type ResearchSource,
} from '../../../src/ai/research/research-format';
import { modelName } from '../../../src/ai/model-name';
import type { DemoCall, DemoReply } from '../model';

const r = String.raw;

export const RESEARCH_QUESTION = r`What are the best known bounds on gaps between consecutive primes, small and large, and which of them depend on conjectures?`;

const MODEL = 'claude-sonnet-5-5';

const paper = (
  label: string,
  step: string,
  p: {
    title: string;
    authors: string[];
    year: number;
    venue: string;
    doi: string;
    arxiv?: string;
    snippet: string;
  },
): ResearchSource => ({
  label,
  kind: 'paper',
  title: p.title,
  url: `https://doi.org/${p.doi}`,
  site: p.venue,
  date: String(p.year),
  snippet: p.snippet,
  flagged: null,
  read: 'abstract',
  step,
  paper: {
    id: `doi:${p.doi.toLowerCase()}`,
    doi: p.doi,
    arxiv_id: p.arxiv ?? null,
    authors: p.authors,
    year: p.year,
    venue: p.venue,
    pdf_url: p.arxiv ? `https://arxiv.org/pdf/${p.arxiv}` : null,
    is_open: Boolean(p.arxiv),
  },
  pdf_id: null,
  page: null,
  start: null,
  end: null,
});

const SOURCES: ResearchSource[] = [
  paper('Source 1', 'q1', {
    title: 'Bounded gaps between primes',
    authors: ['Yitang Zhang'],
    year: 2014,
    venue: 'Annals of Mathematics',
    doi: '10.4007/annals.2014.179.3.7',
    snippet:
      'It is proved that lim inf (p_{n+1} − p_n) < 7 × 10^7, where p_n is the n-th prime.',
  }),
  paper('Source 2', 'q1', {
    title: 'Small gaps between primes',
    authors: ['James Maynard'],
    year: 2015,
    venue: 'Annals of Mathematics',
    doi: '10.4007/annals.2015.181.1.7',
    arxiv: '1311.4600',
    snippet:
      'We introduce a refinement of the GPY sieve method for studying prime k-tuples and small gaps between primes.',
  }),
  paper('Source 3', 'q1', {
    title:
      'Variants of the Selberg sieve, and bounded intervals containing many primes',
    authors: ['D. H. J. Polymath'],
    year: 2014,
    venue: 'Research in the Mathematical Sciences',
    doi: '10.1186/s40687-014-0012-7',
    arxiv: '1407.4897',
    snippet:
      'As a consequence, we can obtain the bound H_1 ≤ 246 unconditionally, and H_1 ≤ 6 under the assumption of the generalized Elliott-Halberstam conjecture.',
  }),
  paper('Source 4', 'q2', {
    title: 'Primes in tuples I',
    authors: ['Daniel A. Goldston', 'János Pintz', 'Cem Y. Yıldırım'],
    year: 2009,
    venue: 'Annals of Mathematics',
    doi: '10.4007/annals.2009.170.819',
    arxiv: 'math/0508185',
    snippet:
      'Assuming the Elliott-Halberstam conjecture, we prove that there are infinitely often primes differing by 16 or less.',
  }),
  paper('Source 5', 'q3', {
    title: 'The difference between consecutive primes, II',
    authors: ['R. C. Baker', 'G. Harman', 'J. Pintz'],
    year: 2001,
    venue: 'Proceedings of the London Mathematical Society',
    doi: '10.1112/plms/83.3.532',
    snippet:
      'The aim of this paper is to show that, for all large x, the interval [x − x^0.525, x] contains prime numbers.',
  }),
  paper('Source 6', 'q3', {
    title: 'Long gaps between primes',
    authors: [
      'Kevin Ford',
      'Ben Green',
      'Sergei Konyagin',
      'James Maynard',
      'Terence Tao',
    ],
    year: 2018,
    venue: 'Journal of the American Mathematical Society',
    doi: '10.1090/jams/876',
    arxiv: '1412.5029',
    snippet:
      'Our main new ingredient is a generalization of a hypergraph covering theorem of Pippenger and Spencer, allowing for fractional hyperedges.',
  }),
];

const REPORT = r`## Small gaps

The first finite bound is Zhang's: $\liminf_{n \to \infty} (p_{n+1} - p_n) < 7 \times 10^7$, from a refinement of the Goldston–Pintz–Yıldırım method whose new ingredient is a stronger Bombieri–Vinogradov estimate for moduli without large prime factors [Source 1]. Maynard's refinement of the sieve weights needs only the Bombieri–Vinogradov theorem itself and gives $\liminf (p_{n+1} - p_n) \le 600$, and for the first time $\liminf (p_{n+m} - p_n) < \infty$ for every $m \ge 1$ [Source 2]. Polymath pushed the same method, with more general sieve weights and larger computations, to $\liminf (p_{n+1} - p_n) \le 246$, the best bound that assumes nothing [Source 3].

## What the conjectures add

Under the Elliott–Halberstam conjecture, Goldston, Pintz, and Yıldırım already had gaps of at most $16$ infinitely often, and unconditionally $\liminf (p_{n+1} - p_n)/\log p_n = 0$ [Source 4]. Maynard's method brings the conditional bound to $12$ [Source 2], and under the generalised Elliott–Halberstam conjecture to $6$ [Source 3]. Polymath also shows that $6$ is the most that purely sieve-theoretic arguments can give, by a form of Selberg's parity problem, so twin primes need a new idea [Source 3].

## Large gaps

The best upper bound comes from primes in short intervals: for all large $x$ the interval $[x - x^{0.525}, x]$ contains a prime, so $p_{n+1} - p_n \ll p_n^{0.525}$ [Source 5]. In the other direction, Ford, Green, Konyagin, Maynard, and Tao show that the largest gap between primes below $X$ is at least a constant times

$$\frac{\log X \, \log\log X \, \log\log\log\log X}{\log\log\log X}$$

for large $X$, by a generalisation of the hypergraph covering theorem of Pippenger and Spencer [Source 6].

## What remains open

- Whether gaps of $2$ occur infinitely often, the twin prime conjecture: sieve methods alone stop at $6$ [Source 3].
- Cramér's conjecture that $p_{n+1} - p_n = O\big((\log p_n)^2\big)$: the proved upper bound is still a power of $p_n$ [Source 5].
- The constant in the lower bound for long gaps: the sources read give its order of growth, not its value [Source 6].`;

const STEPS: ResearchRecord['steps'] = [
  {
    id: 'q1',
    question: r`What is the best unconditional bound on $\liminf (p_{n+1} - p_n)$, and how was it reached?`,
    where: ['papers'],
    state: 'done',
    round: 0,
    parent: null,
    note: '3 findings.',
    read: 3,
  },
  {
    id: 'q2',
    question:
      'What do the Elliott–Halberstam conjectures add, and where do sieve methods stop?',
    where: ['papers', 'library'],
    state: 'done',
    round: 0,
    parent: null,
    note: '1 read earlier, 2 findings.',
    read: 1,
  },
  {
    id: 'q3',
    question:
      'How large can the gap after a prime be, and what are the best upper and lower bounds?',
    where: ['papers'],
    state: 'done',
    round: 0,
    parent: null,
    note: '2 findings.',
    read: 2,
  },
];

const NOTES: ResearchRecord['notes'] = [
  {
    step: 'q1',
    findings: [
      {
        text: 'Zhang: the lim inf of the gap is below 7 × 10^7, with a stronger Bombieri–Vinogradov estimate for smooth moduli.',
        labels: ['Source 1'],
      },
      {
        text: 'Maynard: the lim inf is at most 600 using only Bombieri–Vinogradov, and gaps between m + 1 primes are bounded for every m.',
        labels: ['Source 2'],
      },
      {
        text: 'Polymath: the lim inf is at most 246 unconditionally.',
        labels: ['Source 3'],
      },
    ],
    gaps: [],
  },
  {
    step: 'q2',
    findings: [
      {
        text: 'Goldston, Pintz, and Yıldırım: under Elliott–Halberstam, gaps of at most 16 infinitely often; unconditionally the lim inf of the gap over log p is 0.',
        labels: ['Source 4'],
      },
      {
        text: 'Under the generalised Elliott–Halberstam conjecture the bound is 6, and 6 is the limit of sieve methods because of the parity problem.',
        labels: ['Source 3'],
      },
    ],
    gaps: [],
  },
  {
    step: 'q3',
    findings: [
      {
        text: 'Baker, Harman, and Pintz: every interval [x − x^0.525, x] with x large contains a prime.',
        labels: ['Source 5'],
      },
      {
        text: 'Ford, Green, Konyagin, Maynard, and Tao: the largest gap below X grows at least like log X log log X log log log log X / log log log X.',
        labels: ['Source 6'],
      },
    ],
    gaps: [],
  },
];

/** The calls the run made: the plan (not counted against the month), one note for each sub-question, and the report. */
const CALLS: DemoCall[] = [
  { provider: 'anthropic', model: MODEL, input: 2_900, output: 310, ms: 6_200 },
  { provider: 'anthropic', model: MODEL, input: 5_400, output: 520, ms: 9_800 },
  { provider: 'anthropic', model: MODEL, input: 4_100, output: 430, ms: 8_100 },
  { provider: 'anthropic', model: MODEL, input: 4_700, output: 470, ms: 8_900 },
  {
    provider: 'anthropic',
    model: MODEL,
    input: 9_600,
    output: 1_350,
    ms: 31_000,
  },
];

const monthOf = (at: Date) =>
  new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1))
    .toISOString()
    .slice(0, 10);

/** The finished run, asked by the tester on Pro (its ceilings), answered on Axya's standard model. */
export function researchReply(asker: { id: string; name: string }): DemoReply {
  const ceilings = researchCeilings('pro');
  const seconds =
    Math.ceil(CALLS.reduce((sum, c) => sum + c.ms, 0) / 1000) + 40;
  return {
    text: REPORT,
    seconds,
    calls: CALLS,
    render: (asked, ended) => {
      const started = new Date(asked.getTime() + 50_000);
      const amount = researchMessages(ceilings);
      const record: ResearchRecord = {
        v: 1,
        phase: 'complete',
        question: RESEARCH_QUESTION,
        title: 'Gaps between consecutive primes',
        asked_by: asker,
        model: {
          provider: 'anthropic',
          provider_name: 'Anthropic',
          model: MODEL,
          name: modelName(MODEL),
          source: 'platform',
          requested_provider: null,
          requested_model: null,
        },
        plan: { id: 'pro', name: 'Pro' },
        ceilings,
        available: ['papers', 'chat', 'library'],
        steps: STEPS,
        sources: SOURCES,
        skipped: [],
        notes: NOTES,
        uncertain: uncertainOf(REPORT),
        used: {
          model_calls: CALLS.length - 1,
          sources: SOURCES.length,
          follow_ups: 0,
          rounds: 0,
          input_tokens: CALLS.reduce((sum, c) => sum + c.input, 0),
          output_tokens: CALLS.reduce((sum, c) => sum + c.output, 0),
        },
        counted: {
          measure: 'messages',
          period: monthOf(started),
          amount,
          returned: amount - STEPS.length,
        },
        created_at: asked.toISOString(),
        started_at: started.toISOString(),
        ended_at: ended.toISOString(),
        beat_at: ended.toISOString(),
        note: null,
        development: false,
      };
      return withResearch(REPORT, record);
    },
  };
}
