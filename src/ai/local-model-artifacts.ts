/**
 * Scripted answers that carry Axya's artifacts, for the local test model: a question with one of these words answers with real, correct examples of that kind, so every artifact can be built, streamed, and looked at without a provider. `[artifacts]` answers with all of them; `[broken]` with blocks that do not parse and a proof with a wrong step, to show how failures look. The examples are checked by the frontend's own readers in frontend/lib/axya/artifacts/Instructions.test.ts.
 *
 *   [lean] [logic] [circuit] [quantum] [verification] [plot] (or [astrophysics]) [chemistry] [diagram] [latex] (or [tikz]) [table] [learning] (or [walkthrough], [quiz]) [cards] (or [flashcards]) [broken] [artifacts]
 */

const FENCE = '```';
const block = (fence: string, body: string) =>
  `${FENCE}${fence}\n${body}\n${FENCE}`;
const json = (value: unknown) => JSON.stringify(value, null, 2);
const footer = '_Local test model: no model was called._';

const lean = [
  'By induction on $n$. Adding the next odd number $2n + 1$ to $n^2$ gives $(n + 1)^2$. In Lean 4 with Mathlib, with the goals Lean shows after the step case opens, after the rewrite, and after `ring`:',
  '',
  block(
    'lean',
    [
      'import Mathlib',
      '',
      'open Finset in',
      'theorem sum_odd (n : ℕ) :',
      '    ∑ i ∈ range n, (2 * i + 1) = n ^ 2 := by',
      '  induction n with',
      '  | zero => simp',
      '  | succ n ih =>',
      '    rw [sum_range_succ, ih]',
      '    ring',
      '/- goal 8',
      'case succ',
      'n : ℕ',
      'ih : ∑ i ∈ range n, (2 * i + 1) = n ^ 2',
      '⊢ ∑ i ∈ range (n + 1), (2 * i + 1) = (n + 1) ^ 2',
      '-/',
      '/- goal 9',
      'case succ',
      'n : ℕ',
      'ih : ∑ i ∈ range n, (2 * i + 1) = n ^ 2',
      '⊢ n ^ 2 + (2 * n + 1) = (n + 1) ^ 2',
      '-/',
      '/- goal 10',
      'no goals',
      '-/',
    ].join('\n'),
  ),
  '',
  '`sum_range_succ` splits off the last term, the induction hypothesis replaces the rest by $n^2$, and `ring` closes $n^2 + (2n + 1) = (n + 1)^2$.',
].join('\n');

const logic = [
  'An implication and its contrapositive have the same truth table:',
  '',
  block('truth-table', ['p -> q', '~q -> ~p'].join('\n')),
  '',
  'From $p \\to q$ and $q \\to r$, natural deduction derives $p \\to r$: assume $p$, eliminate both implications, then introduce $p \\to r$, discharging the assumption.',
  '',
  block(
    'proof',
    json({
      formula: 'p -> r',
      rule: '->I',
      discharge: '1',
      from: [
        {
          formula: 'r',
          rule: '->E',
          from: [
            {
              formula: 'q',
              rule: '->E',
              from: [{ formula: 'p', assume: '1' }, { formula: 'p -> q' }],
            },
            { formula: 'q -> r' },
          ],
        },
      ],
    }),
  ),
  '',
  'In the sequent calculus, conjunction commutes:',
  '',
  block(
    'sequent',
    json({
      sequent: '|- p & q -> q & p',
      rule: '->R',
      from: [
        {
          sequent: 'p & q |- q & p',
          rule: '&R',
          from: [
            {
              sequent: 'p & q |- q',
              rule: '&L',
              from: [{ sequent: 'p, q |- q', rule: 'Ax' }],
            },
            {
              sequent: 'p & q |- p',
              rule: '&L',
              from: [{ sequent: 'p, q |- p', rule: 'Ax' }],
            },
          ],
        },
      ],
    }),
  ),
  '',
  'And the disjunctive syllogism as a Fitch proof, by cases on $p \\lor q$:',
  '',
  block(
    'fitch',
    [
      '1 | p | q        premise',
      '2 | ~p           premise',
      '3 | | p          assumption',
      '4 | | ⊥          ~E 3, 2',
      '5 | | q          ⊥E 4',
      '6 | | q          assumption',
      '7 | | q          R 6',
      '8 | q            |E 1, 3-5, 6-7',
    ].join('\n'),
  ),
].join('\n');

const circuit = [
  'A full adder adds three bits: the sum is $S = A \\oplus B \\oplus C_{in}$ and the carry is $C_{out} = AB + C_{in}(A \\oplus B)$. Toggle the inputs to follow the signal:',
  '',
  block(
    'circuit',
    [
      'inputs: A B Cin',
      'outputs: S Cout',
      'X1 = XOR(A, B)',
      'S = XOR(X1, Cin)',
      'C1 = AND(A, B)',
      'C2 = AND(X1, Cin)',
      'Cout = OR(C1, C2)',
    ].join('\n'),
  ),
].join('\n');

const quantum = [
  'A Hadamard on the first qubit and two CNOTs prepare the GHZ state $\\tfrac{1}{\\sqrt{2}}(\\lvert 000\\rangle + \\lvert 111\\rangle)$; measuring gives $000$ or $111$, each with probability $\\tfrac12$:',
  '',
  block(
    'quantum',
    [
      'OPENQASM 2.0;',
      'include "qelib1.inc";',
      'qreg q[3];',
      'creg c[3];',
      'h q[0];',
      'cx q[0], q[1];',
      'cx q[1], q[2];',
      'measure q -> c;',
    ].join('\n'),
  ),
  '',
  'A rotation $R_y(\\theta)$ takes $\\lvert 0\\rangle$ to $\\cos\\tfrac{\\theta}{2}\\lvert 0\\rangle + \\sin\\tfrac{\\theta}{2}\\lvert 1\\rangle$, so with $\\theta = \\pi/3$ the outcome $0$ has probability $\\cos^2\\tfrac{\\pi}{6} = \\tfrac34$:',
  '',
  block(
    'quantum',
    [
      'OPENQASM 3.0;',
      'qubit[1] q;',
      'bit[1] c;',
      'ry(pi/3) q[0];',
      'c = measure q;',
    ].join('\n'),
  ),
].join('\n');

const verification = [
  'The loop sums $0$ to $n - 1$. The invariant $2s = i(i - 1)$ with $0 \\le i \\le n$ holds on entry, survives one pass of the body, and at exit, where $i = n$, gives the postcondition; $n - i$ decreases and stays nonnegative, so the loop ends. Twice the sum is used so nothing divides.',
  '',
  block(
    'verification',
    json({
      title: 'Sum of 0 to n - 1',
      language: 'dafny',
      program: [
        'method Sum(n: nat) returns (s: nat)',
        '  ensures 2 * s == n * (n - 1)',
        '{',
        '  var i := 0;',
        '  s := 0;',
        '  while i < n',
        '    invariant 0 <= i <= n',
        '    invariant 2 * s == i * (i - 1)',
        '    decreases n - i',
        '  {',
        '    s := s + i;',
        '    i := i + 1;',
        '  }',
        '}',
      ],
      pre: 'n >= 0',
      invariants: ['0 <= i <= n', '2 * s == i * (i - 1)'],
      variant: 'n - i',
      post: '2 * s == n * (n - 1)',
      types: { n: 'nat', i: 'int', s: 'int' },
      obligations: [
        {
          name: 'Holds on entry',
          statement: '0 <= 0 <= n && 2 * 0 == 0 * (0 - 1)',
          status: 'discharged',
          by: 'arithmetic',
        },
        {
          name: 'Kept by the body',
          statement:
            '0 <= i <= n && 2 * s == i * (i - 1) && i < n ==> 0 <= i + 1 <= n && 2 * (s + i) == (i + 1) * i',
          status: 'discharged',
          by: 'arithmetic',
        },
        {
          name: 'Gives the postcondition',
          statement:
            '0 <= i <= n && 2 * s == i * (i - 1) && !(i < n) ==> 2 * s == n * (n - 1)',
          status: 'discharged',
          by: 'i = n at exit',
        },
        {
          name: 'Variant decreases and is bounded',
          statement: '0 <= i < n ==> 0 <= n - (i + 1) < n - i',
          status: 'discharged',
        },
      ],
    }),
  ),
].join('\n');

/* CODATA 2018 exact values of h, c, and k, and Wien's displacement constant. */
const codata = {
  h: 6.62607015e-34,
  c: 299792458,
  k: 1.380649e-23,
  b: 2.897771955e-3,
};
/* Planck's law at wavelength `lambda` in nanometres, in kilowatts per steradian per square metre per nanometre. */
const planckAt = (lambda: string, kelvin: number) =>
  `1e-12 * 2*h*c^2/((${lambda})*1e-9)^5/(exp(h*c/((${lambda})*1e-9*k*${kelvin}))-1)`;
const planckIn = (kelvin: number) => planckAt('x', kelvin);

const plot = [
  "Planck's law gives a black body's spectral radiance $B_\\lambda(T) = \\dfrac{2hc^2}{\\lambda^5}\\dfrac{1}{e^{hc/\\lambda k T} - 1}$. Computed from the CODATA constants for three temperatures, each curve peaks where Wien's law puts it, $\\lambda_{\\max} = b/T$: 724 nm at 4,000 K, 502 nm for the Sun at 5,772 K, and 414 nm at 7,000 K.",
  '',
  block(
    'plot',
    json({
      title: "Planck's law",
      x: { label: 'Wavelength', unit: 'nm', min: 100, max: 2500 },
      y: { label: 'Spectral radiance', unit: 'kW sr⁻¹ m⁻² nm⁻¹', min: 0 },
      constants: codata,
      curves: [
        { label: '7,000 K', y: planckIn(7000), peak: true },
        { label: '5,772 K, the Sun', y: planckIn(5772), peak: true },
        { label: '4,000 K', y: planckIn(4000), peak: true },
      ],
      readouts: [
        { label: 'Wien peak of the Sun', value: 'b/5772*1e9', unit: 'nm' },
        {
          label: 'Peak radiance of the Sun',
          value: planckAt('b/5772*1e9', 5772),
          unit: 'kW sr⁻¹ m⁻² nm⁻¹',
        },
      ],
    }),
  ),
  '',
  'A Hertzsprung–Russell diagram puts stars by surface temperature, hottest on the left, against luminosity in solar units, both on logarithmic axes. The main sequence runs from Proxima Centauri up to Vega; the giants sit above it and the white dwarf Sirius B below.',
  '',
  block(
    'plot',
    json({
      title: 'Hertzsprung–Russell diagram',
      x: {
        label: 'Surface temperature',
        unit: 'K',
        scale: 'log',
        reverse: true,
        min: 2500,
        max: 30000,
      },
      y: {
        label: 'Luminosity',
        unit: 'L☉',
        scale: 'log',
        min: 0.0005,
        max: 1000000,
      },
      series: [
        {
          label: 'Main sequence',
          points: [
            [3042, 0.00155, 'Proxima Centauri'],
            [5772, 1, 'Sun'],
            [5790, 1.519, 'Alpha Centauri A'],
            [6530, 6.93, 'Procyon A'],
            [7670, 10.6, 'Altair'],
            [9602, 40.1, 'Vega'],
            [9940, 25.4, 'Sirius A'],
          ],
        },
        {
          label: 'Giants and supergiants',
          points: [
            [4286, 170, 'Arcturus'],
            [3910, 439, 'Aldebaran'],
            [3600, 126000, 'Betelgeuse'],
            [12100, 120000, 'Rigel'],
          ],
        },
        { label: 'White dwarfs', points: [[25000, 0.056, 'Sirius B']] },
      ],
    }),
  ),
  '',
  "Mars's orbit from its elements, $a = 1.5237$ AU and $e = 0.0934$, with the Sun at a focus and Earth's orbit for scale. Kepler's third law in solar units, $T^2 = a^3$, gives its period:",
  '',
  block(
    'plot',
    json({
      title: 'Orbits of Earth and Mars',
      aspect: 'equal',
      x: { label: 'x', unit: 'AU' },
      y: { label: 'y', unit: 'AU' },
      constants: { aE: 1.000001, eE: 0.0167, aM: 1.523679, eM: 0.0934 },
      parametric: [
        {
          label: 'Earth',
          x: 'aE*(cos(t) - eE)',
          y: 'aE*sqrt(1 - eE^2)*sin(t)',
          t: [0, '2*pi'],
        },
        {
          label: 'Mars',
          x: 'aM*(cos(t) - eM)',
          y: 'aM*sqrt(1 - eM^2)*sin(t)',
          t: [0, '2*pi'],
        },
      ],
      series: [{ label: 'Sun', points: [[0, 0, 'Sun']] }],
      readouts: [
        { label: 'Period of Mars', value: 'aM^1.5', unit: 'yr' },
        { label: 'Period of Earth', value: 'aE^1.5', unit: 'yr' },
        { label: 'Perihelion of Mars', value: 'aM*(1 - eM)', unit: 'AU' },
        { label: 'Aphelion of Mars', value: 'aM*(1 + eM)', unit: 'AU' },
      ],
    }),
  ),
].join('\n');

const chemistry = [
  'Caffeine is 1,3,7-trimethylxanthine, $\\mathrm{C_8H_{10}N_4O_2}$:',
  '',
  block('smiles', 'CN1C=NC2=C1C(=O)N(C(=O)N2C)C'),
  '',
  'Ethanol, from a MOL file with its own coordinates:',
  '',
  block(
    'mol',
    [
      'ethanol',
      '  Axya',
      '',
      '  3  2  0  0  0  0  0  0  0  0999 V2000',
      '   -0.7500    0.2165    0.0000 C   0  0  0  0  0  0  0  0  0  0  0  0',
      '    0.0000   -0.2165    0.0000 C   0  0  0  0  0  0  0  0  0  0  0  0',
      '    0.7500    0.2165    0.0000 O   0  0  0  0  0  0  0  0  0  0  0  0',
      '  1  2  1  0',
      '  2  3  1  0',
      'M  END',
    ].join('\n'),
  ),
].join('\n');

const diagram = [
  "Bourgade's proof that extreme gaps of Wigner matrices are universal runs in four steps:",
  '',
  block(
    'mermaid',
    [
      'flowchart TD',
      '  A[Local law] --> B[Rigidity of eigenvalues]',
      '  B --> C{Small Gaussian part?}',
      '  C -->|yes| D[Short-time Dyson Brownian motion]',
      '  C -->|no| E[Add one by a matrix comparison]',
      '  E --> D',
      '  D --> F([Universal extreme gaps])',
    ].join('\n'),
  ),
].join('\n');

const latex = [
  'The eigenvalues on the line, with the smallest gap marked, as a TikZ figure:',
  '',
  block(
    'tikz',
    [
      '\\begin{tikzpicture}',
      '  \\draw[->] (-0.3,0) -- (8.4,0) node[right] {$\\mathbb{R}$};',
      ...[0.4, 1.3, 2.1, 2.45, 3.6, 4.5, 5.6, 6.3, 7.5].map(
        (x) => `  \\filldraw[blue] (${x},0) circle (0.07);`,
      ),
      '  \\draw[<->, red] (2.1,0.45) -- (2.45,0.45);',
      '  \\node at (2.27,0.95) {$\\delta_{\\min}$};',
      '\\end{tikzpicture}',
    ].join('\n'),
  ),
  '',
  "And Euler's identity as a LaTeX fragment to compile:",
  '',
  block(
    'latex',
    [
      '\\begin{align}',
      '  e^{i\\pi} + 1 &= 0 \\\\',
      '  e^{i\\theta} &= \\cos\\theta + i\\sin\\theta',
      '\\end{align}',
    ].join('\n'),
  ),
].join('\n');

const table = [
  'Some well-known stars, with their surface temperatures and luminosities in solar units:',
  '',
  block(
    'table',
    json({
      caption: 'Nearby and bright stars',
      columns: [
        'Star',
        { label: 'Temperature', unit: 'K' },
        { label: 'Luminosity', unit: 'L☉' },
        { label: 'Distance', unit: 'ly' },
      ],
      rows: [
        ['Sun', 5772, 1, null],
        ['Proxima Centauri', 3042, 0.00155, 4.25],
        ['Alpha Centauri A', 5790, 1.519, 4.37],
        ['Sirius A', 9940, 25.4, 8.6],
        ['Vega', 9602, 40.1, 25],
        ['Arcturus', 4286, 170, 36.7],
      ],
      note: 'The Sun is the reference for luminosity, so it has no distance in light years here.',
    }),
  ),
  '',
  'A symmetric matrix and a rotation: the first has eigenvalues $3$ and $1$, the second is written in TeX.',
  '',
  block(
    'matrix',
    json({
      matrices: [
        {
          name: 'A',
          rows: [
            [2, 1],
            [1, 2],
          ],
        },
        {
          name: 'R(\\theta)',
          rows: [
            ['\\cos\\theta', '-\\sin\\theta'],
            ['\\sin\\theta', '\\cos\\theta'],
          ],
        },
      ],
    }),
  ),
].join('\n');

const broken = [
  'These blocks are broken on purpose, to show how a failure looks.',
  '',
  'A plot whose JSON is missing a comma:',
  '',
  block(
    'plot',
    '{\n  "x": {"min": 0, "max": 1}\n  "curves": [{"y": "x^2"}]\n}',
  ),
  '',
  'A circuit with a gate that does not exist:',
  '',
  block('quantum', 'qreg q[2];\nh q[0];\nfoo q[0], q[1];'),
  '',
  'A proof whose last step is not an instance of its rule (it claims $q \\to p$ from a derivation of $q$ under the assumption $p$):',
  '',
  block(
    'proof',
    json({
      formula: 'q -> p',
      rule: '->I',
      discharge: '1',
      from: [
        {
          formula: 'q',
          rule: '->E',
          from: [{ formula: 'p', assume: '1' }, { formula: 'p -> q' }],
        },
      ],
    }),
  ),
].join('\n');

const learning = [
  "Euclid's proof, a step at a time: try to see each step coming before you press Next.",
  '',
  block(
    'walkthrough',
    json({
      title: 'There are infinitely many primes',
      statement: 'For every finite list of primes there is a prime not on it.',
      idea: 'Multiply the primes you have and add one: the result is divisible by some prime, and by none of yours.',
      steps: [
        {
          claim: 'Let $p_1, p_2, \\dots, p_n$ be any finite list of primes.',
          why: 'We show the list misses a prime.',
          kind: 'setup',
        },
        {
          claim: 'Let $N = p_1 p_2 \\cdots p_n + 1$.',
          why: 'A number built from the list, one more than a multiple of each prime on it.',
          uses: [1],
          kind: 'setup',
        },
        {
          claim: '$N$ has a prime factor $q$.',
          why: 'Every integer greater than $1$ has one, and $N \\ge 3$.',
          uses: [2],
          detail:
            'The smallest divisor of $N$ greater than $1$ is prime: any factorization of it would give a smaller divisor.',
        },
        {
          claim: '$q$ is not any $p_i$.',
          why: 'Dividing $N$ by $p_i$ leaves remainder $1$, so $p_i \\nmid N$, while $q \\mid N$.',
          uses: [2, 3],
          kind: 'conclude',
        },
      ],
      takeaways: [
        'To show a set is infinite, show that every finite part of it misses something.',
        'Adding one to a product is a standard way to escape every factor at once.',
      ],
    }),
  ),
  '',
  'The quadratic formula, derived by completing the square:',
  '',
  block(
    'derivation',
    json({
      title: 'The quadratic formula',
      start: 'ax^2 + bx + c = 0',
      steps: [
        {
          tex: '\\iff x^2 + \\tfrac{b}{a}x = -\\tfrac{c}{a}',
          reason: 'divide by $a \\ne 0$ and move $c$ across',
        },
        {
          tex: '\\iff \\left(x + \\tfrac{b}{2a}\\right)^2 = \\tfrac{b^2 - 4ac}{4a^2}',
          reason: 'add $\\left(\\tfrac{b}{2a}\\right)^2$ to both sides',
        },
        {
          tex: '\\iff x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}',
          reason: 'take square roots and subtract $\\tfrac{b}{2a}$',
        },
      ],
      result: 'Real roots exist exactly when $b^2 - 4ac \\ge 0$.',
    }),
  ),
  '',
  'Now check yourself:',
  '',
  block(
    'quiz',
    json({
      title: 'Primes and quadratics',
      questions: [
        {
          prompt: "In Euclid's proof, why can $q$ not be one of the $p_i$?",
          choices: [
            'Because $q > N$',
            'Because each $p_i$ leaves remainder $1$ when dividing $N$',
            'Because $N$ is prime',
          ],
          answer: 1,
          explanation:
            '$N$ need not be prime itself; it only needs a prime factor that none of the $p_i$ can be.',
        },
        {
          prompt: 'How many real roots does $x^2 + 2x + 5 = 0$ have?',
          choices: ['None', 'One', 'Two'],
          answer: 0,
          explanation: 'The discriminant is $4 - 20 = -16 < 0$.',
        },
        {
          prompt:
            'Complete the square: write $x^2 + 6x + 2$ as $(x + h)^2 + k$.',
          answer: '$(x + 3)^2 - 7$',
          explanation: 'Half of $6$ is $3$, and $2 - 3^2 = -7$.',
        },
      ],
    }),
  ),
].join('\n');

const cards = [
  'Cards for what we covered, one idea each. Turn one over to test yourself, and save them to review them later:',
  '',
  block(
    'cards',
    json({
      title: 'Primes and quadratics',
      cards: [
        {
          front:
            'Why does $p_1 p_2 \\cdots p_n + 1$ have a prime factor outside the list?',
          back: 'Each $p_i$ leaves remainder $1$ when it divides it, yet it is greater than $1$, so some prime divides it.',
        },
        {
          front: 'When does $ax^2 + bx + c = 0$ have real roots?',
          back: 'Exactly when the discriminant $b^2 - 4ac \\ge 0$.',
        },
        {
          front: 'Complete the square: $x^2 + 6x$',
          back: '$(x + 3)^2 - 9$',
        },
      ],
    }),
  ),
].join('\n');

const answers: Record<string, string> = {
  lean,
  logic,
  circuit,
  quantum,
  verification,
  plot,
  astrophysics: plot,
  chemistry,
  diagram,
  latex,
  tikz: latex,
  table,
  learning,
  walkthrough: learning,
  quiz: learning,
  cards,
  flashcards: cards,
  broken,
};

const all = [
  '## Lean',
  lean,
  '## Logic',
  logic,
  '## Circuits',
  circuit,
  '## Quantum circuits',
  quantum,
  '## Verification',
  verification,
  '## Astrophysics',
  plot,
  '## Chemistry',
  chemistry,
  '## Diagrams',
  diagram,
  '## TikZ and LaTeX',
  latex,
  '## Tables and matrices',
  table,
  '## Learning',
  learning,
  '## Flashcards',
  cards,
].join('\n\n');

/** Learning mode's first reply to an ordinary question, as a tutor measures before teaching: what the goal depends on, as a quiz to try before anything is explained. */
export const LOCAL_LEARNING_START = [
  'Before I explain anything, let me see what you already hold, so we can skip it. Try these without looking anything up; it is fine not to know.',
  '',
  block(
    'quiz',
    json({
      title: 'Where you are starting from',
      questions: [
        {
          prompt: 'Which of these is a prime number?',
          choices: ['$1$', '$9$', '$13$', '$21$'],
          answer: 2,
          explanation:
            '$1$ is not prime by definition, $9 = 3^2$, and $21 = 3 \\cdot 7$.',
        },
        {
          prompt:
            'In your own words, what does it mean for a set to be infinite?',
          answer:
            'It has no finite size: for every natural number $n$, it has more than $n$ elements. Equivalently, no finite list contains all of it.',
        },
      ],
    }),
  ),
  '',
  'Tell me how these went, and what you want to be able to do at the end, and I will plan the steps from there.',
  '',
  footer,
].join('\n');

/** Every scripted artifact answer by its word, for the tests. */
export const LOCAL_ARTIFACT_ANSWERS: Record<string, string> = {
  ...answers,
  artifacts: all,
};

/** The scripted answer a question asks for with one of the words above, or null for an ordinary local answer. */
export function localArtifactAnswer(question: string): string | null {
  const word =
    /\[(artifacts|lean|logic|circuit|quantum|verification|plot|astrophysics|chemistry|diagram|latex|tikz|table|learning|walkthrough|quiz|cards|flashcards|broken)\]/i.exec(
      question,
    )?.[1];
  if (!word) return null;
  return `${LOCAL_ARTIFACT_ANSWERS[word.toLowerCase()]}\n\n${footer}`;
}
