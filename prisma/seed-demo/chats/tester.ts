/**
 * Every chat of the demonstration world. The tester has ten in use, each showing particular features with real, checkable mathematics:
 *
 * 1. Reading Grover (1996): an arXiv paper read by the server, replies citing its passages, highlights, a comment on the tester's highlight, and a quote from the PDF; shared with Feynman.
 * 2. Grover search on two qubits: a quantum circuit and a plot, a reply answered again after the first was stopped, and a paper moved to the trash.
 * 3. Hilbert's basis theorem, from the seminar recording: a recording with its transcript, replies citing its moments, and a recording in the trash (turns written by extras-seed.ts).
 * 4. Gaps between primes, researched: a deep research run with its report.
 * 5. Riemann 1859, read from a scan: a PDF with no text layer read optically (extras-seed.ts).
 * 6. Prime gaps: the records and Maynard's paper: a table and a plot computed here, and a second paper cited; shared with Hardy.
 * 7. Euler's Basel paper, linked from the test source: a linked repository cited by line, and a deleted question (extras-seed.ts).
 * 8. Contraposition, in Fitch and in Lean: natural-deduction proofs, a truth table, Lean with its goals, an edited question, and a note in the trash.
 * 9. Fixed points of a random permutation: a Fusion answer with a disagreement settled.
 * 10. Simple closed geodesics on the punctured torus: Mirzakhani and the tester talking, a mention, and a note, a whiteboard, a graph, and a code panel with their histories.
 *
 * Besides these: a chat of the tester's in the trash, a chat inside the trashed project, and Lise Meitner's chat, which holds the failed paper read and the failed recording the operators' panel shows (operations-seed.ts). Pure.
 */
import {
  flatTorusCounts,
  groverAngle,
  groverIterations,
  groverSuccess,
  maximalGaps,
  sci,
  sig,
  commas,
} from './compute';
import { researchReply, RESEARCH_QUESTION } from './research';
import {
  boardContent,
  boardLatex,
  boardShape,
  boardText,
  chat,
  codeContent,
  fitch,
  fused,
  graphContent,
  lean,
  mermaid,
  noteContent,
  panel,
  plot,
  quantum,
  stopped,
  table,
  truthTable,
  turn,
  v,
} from './kit';
import { TESTER_ID, type DemoChat } from '../model';

const r = String.raw;
/** Inline code, for the raw templates (where an escaped backtick would keep its backslash). */
const ic = (text: string) => `\`${text}\``;

/* Grover over 2^20 items, and over 64 for the plot. */
const BIG = 2 ** 20;
const bigK = groverIterations(BIG);
const plotN = 64;
const plotK = groverIterations(plotN);

/* Record gaps between primes below 2.2 million. */
const records = maximalGaps(2_200_000);
const last12Best = records
  .slice(-12)
  .reduce((best, x) =>
    x[1] / Math.log(x[0]) ** 2 > best[1] / Math.log(best[0]) ** 2 ? x : best,
  );

/* The square torus: all lattice points against the primitive ones, up to sign. */
const flat = [10, 100, 1000].map((L) => ({ L, ...flatTorusCounts(L) }));

/* Partial sums of the Basel series. */
const basel = [10, 100, 1000].map((n) => {
  let s = 0;
  for (let k = 1; k <= n; k++) s += 1 / (k * k);
  return [n, s.toFixed(7)] as const;
});

export const CHATS: DemoChat[] = [
  /* 1. A paper read, cited, highlighted, and quoted. */
  chat({
    key: 'grover-paper',
    title: 'Reading Grover (1996)',
    owner: 'razz',
    project: 'quantum',
    people: ['feynman'],
    day: 3,
    stars: ['razz'],
    papers: ['grover'],
    turns: [
      turn(
        'What problem does Grover solve, and how much faster is it than searching classically?',
        r`The problem is unstructured search: {{cite:an unsorted database containing N items out of which just one item satisfies a given condition}}, with no ordering that helps. A classical algorithm can only examine items one at a time, about $N/2$ of them on average. The quantum algorithm finds the item in $O(\sqrt N)$ steps.

The paper also points to a matching lower bound {{cite:There is a matching lower bound on how fast the desired item can be identified}}, due to Bennett, Bernstein, Brassard, and Vazirani: any quantum algorithm needs $\Omega(\sqrt N)$ queries, so the algorithm is within a constant factor of the best possible {{cite:factor of the fastest possible quantum mechanical algorithm}}. The quadratic speed-up is therefore the most one can get for black-box search, which is also why it does not by itself put NP-complete problems in polynomial time.`,
        { cites: true },
      ),
      turn(
        'Is this the essential difference from a probabilistic algorithm?',
        r`Yes. A probabilistic algorithm evolves a vector of probabilities by a stochastic matrix; here the state is a vector of complex amplitudes, and {{cite:the state transition matrix has to be unitary}} so that probabilities, {{cite:given by the square of the absolute values}} of the amplitudes, still sum to one. Amplitudes can cancel. Grover's iteration (a sign flip on the marked item, then inversion about the mean) makes the paths leading to wrong answers interfere destructively and those leading to the right one constructively, adding about $2/\sqrt N$ to the marked amplitude each time, which is where the $\sqrt N$ comes from. A stochastic matrix can only mix probabilities, never cancel them.`,
        {
          by: 'feynman',
          after: 60 * 20,
          cites: true,
          quotes: [
            {
              paper: 'grover',
              page: 2,
              phrase:
                'In order to completely describe the system we need the amplitude in each state',
              length: 140,
            },
          ],
        },
      ),
      turn(
        r`How many iterations should I run for $N = 2^{20}$, and what happens if I run twice as many?`,
        r`Write the start state as $\sin\theta\,|w\rangle + \cos\theta\,|w^\perp\rangle$ with $\sin\theta = 1/\sqrt N$. Each iteration is a rotation by $2\theta$ in that plane, so after $k$ iterations the marked item is measured with probability

$$P_k = \sin^2\big((2k+1)\theta\big).$$

For $N = 2^{20}$, $\theta = \arcsin(2^{-10}) \approx ${sci(groverAngle(BIG), 7)}$ and $\pi/4\theta \approx ${sig(Math.PI / (4 * groverAngle(BIG)), 6)}$, so run $k = ${bigK}$ iterations: $P_{${bigK}} \approx 1 - ${sci(1 - groverSuccess(BIG, bigK), 2)}$. A classical search needs $N/2 = ${commas(BIG / 2).replace(/,/g, '{,}')}$ looks on average.

Running twice as many overshoots. After $${2 * bigK}$ iterations the angle is $(2 \cdot ${2 * bigK} + 1)\theta \approx \pi$, almost back where the state started, and $P_{${2 * bigK}} \approx ${sci(groverSuccess(BIG, 2 * bigK), 2)}$. Unlike a classical search, more work can make the answer worse, which is why the number of marked items must be known, or estimated first (Boyer, Brassard, Høyer, and Tapp handle an unknown number with an expected $O(\sqrt{N/t})$ queries for $t$ marked items).`,
        { after: 60 * 26 },
      ),
    ],
  }),

  /* 2. A circuit, a plot, a reply answered again, and a paper in the trash. */
  chat({
    key: 'grover-circuit',
    title: 'Grover search on two qubits',
    owner: 'razz',
    project: 'quantum',
    day: 5,
    papers: ['aaronson'],
    turns: [
      turn(
        r`Simulate Grover's algorithm on two qubits with the marked item $|11\rangle$.`,
        [
          stopped(
            r`With $N = 4$ the start state $|{+}{+}\rangle$ has overlap $\sin\theta = 1/2$ with $|11\rangle$, so $\theta = \pi/6$, and`,
          ),
          {
            text: r`With $N = 4$ the start state $|{+}{+}\rangle$ has overlap $\sin\theta = 1/2$ with $|11\rangle$, so $\theta = \pi/6$. One iteration rotates the state by $2\theta = \pi/3$, from angle $\pi/6$ to $\pi/2$: exactly onto the marked item. Two qubits is the one size at which a single iteration is exact.

The oracle is a controlled-$Z$, which flips the sign of $|11\rangle$ only. The diffusion $2|s\rangle\langle s| - I$ is $H^{\otimes 2}$, then a sign flip on $|00\rangle$ (an $X$ on each qubit around a controlled-$Z$), then $H^{\otimes 2}$; the sign flip is $I - 2|00\rangle\langle 00|$, which differs from $2|00\rangle\langle 00| - I$ by a global phase only.

${quantum(`OPENQASM 2.0;
include "qelib1.inc";
qreg q[2];
creg c[2];
h q[0];
h q[1];
cz q[0], q[1];
h q[0];
h q[1];
x q[0];
x q[1];
cz q[0], q[1];
x q[0];
x q[1];
h q[0];
h q[1];
measure q -> c;`)}

The simulation gives $11$ with probability $1$. For larger $N$ the best number of iterations is about $\frac{\pi}{4}\sqrt N$ and the success probability rises and falls with $k$; for $N = ${plotN}$ it peaks at $k = ${plotK}$, with $P_{${plotK}} \approx ${sig(groverSuccess(plotN, plotK), 4)}$:

${plot({
  title: `Grover search over ${plotN} items`,
  x: { label: 'Iterations k', min: 0, max: 14 },
  y: { label: 'Probability of the marked item', min: 0, max: 1 },
  constants: { th: `asin(1/sqrt(${plotN}))` },
  curves: [{ label: 'sin²((2k + 1)θ)', y: 'sin((2*x + 1)*th)^2' }],
  series: [
    {
      label: 'Whole iterations',
      points: Array.from({ length: 15 }, (_, k) => [
        k,
        sig(groverSuccess(plotN, k), 4),
      ]),
      style: 'points',
    },
  ],
  marks: [{ x: plotK, label: `k = ${plotK}` }],
})}`,
          },
        ],
      ),
      turn(
        'Then can a quantum computer solve NP-complete problems by searching over every candidate?',
        r`Not in polynomial time by search alone. For a problem whose witnesses are $n$-bit strings, Grover's algorithm checks all $N = 2^n$ candidates with about $\frac{\pi}{4}2^{n/2}$ oracle calls, against $2^n$ classically: a quadratic speed-up, still exponential.

And search cannot do better. Bennett, Bernstein, Brassard, and Vazirani (1997) proved that any quantum algorithm needs $\Omega(\sqrt N)$ queries to find a marked item in an unstructured space, so there are oracles relative to which $\mathrm{NP} \not\subseteq \mathrm{BQP}$. A polynomial-time quantum algorithm for an NP-complete problem would have to use the structure of the problem, as Shor's algorithm uses the periodicity of $x \mapsto a^x \bmod N$; none is known, and most researchers expect none exists.`,
        { after: 40 },
      ),
    ],
  }),

  /* 3. The seminar recording: turns in extras-seed.ts. */
  chat({
    key: 'seminar',
    title: 'Hilbert’s basis theorem, from the seminar recording',
    owner: 'razz',
    project: 'invariants',
    people: ['noether', 'hilbert'],
    day: 2,
    turns: [],
  }),

  /* 4. A deep research run. */
  chat({
    key: 'research-gaps',
    title: 'Gaps between primes, researched',
    owner: 'razz',
    project: 'primes',
    day: 1,
    turns: [
      turn(RESEARCH_QUESTION, researchReply({ id: TESTER_ID, name: 'Razz' })),
    ],
  }),

  /* 5. The scan: turns in extras-seed.ts. */
  chat({
    key: 'riemann-scan',
    title: 'Riemann 1859, read from a scan',
    owner: 'razz',
    project: 'primes',
    people: ['riemann'],
    day: 6,
    turns: [],
  }),

  /* 6. A table and a plot computed here, and Maynard's paper cited. */
  chat({
    key: 'prime-gaps',
    title: 'Prime gaps: the records and Maynard’s paper',
    owner: 'razz',
    project: 'primes',
    people: ['hardy'],
    day: 9,
    stars: ['hardy'],
    papers: ['maynard'],
    turns: [
      turn(
        r`List the record gaps between consecutive primes up to two million and compare them with Cramér's $(\log p)^2$.`,
        r`Cramér's model treats each $n$ as prime with probability $1/\log n$, independently. It predicts an average gap of $\log p$ and record gaps of size about $(\log p)^2$, and Cramér conjectured $\limsup (p_{n+1} - p_n)/(\log p_n)^2 = 1$. Here are the last twelve record gaps below $2.2 \times 10^6$, computed with a sieve:

${table({
  caption: 'Record (maximal) gaps g after the prime p',
  columns: ['p', 'g', '(log p)²', 'g / (log p)²'],
  rows: records
    .slice(-12)
    .map(([p, g]) => [
      p,
      g,
      sig(Math.log(p) ** 2, 4),
      sig(g / Math.log(p) ** 2, 3),
    ]),
})}

${plot({
  title: 'Record prime gaps against (log p)²',
  x: { label: 'p', scale: 'log', min: 2, max: 3_000_000 },
  y: { label: 'Gap', min: 0 },
  curves: [{ label: '(log p)²', y: 'log(x)^2' }],
  series: [
    {
      label: 'Record gaps',
      points: records.map(([p, g]) => [p, g]),
      style: 'line',
    },
  ],
})}

Past $p = 7$ the ratio stays below $1$; among these twelve it is largest at $p = ${last12Best[0]}$, where it is about $${sig(last12Best[1] / Math.log(last12Best[0]) ** 2, 3)}$. The largest ratio known for any record gap is about $0.92$, for the gap of $1132$ after $1693182318746371$ (Nyman, 1999). Granville argued (1995) that Cramér's model undercounts large gaps because it ignores divisibility by small primes, and that the $\limsup$ should be at least $2e^{-\gamma} \approx 1.12$.`,
      ),
      turn(
        'Why does the parity problem stop the sieve before gap 2?',
        r`Selberg's parity problem: a sieve that uses only the distribution of the sequence in arithmetic progressions (its level of distribution) cannot tell numbers with an even number of prime factors from those with an odd number. A sieve weight therefore cannot certify that both $n$ and $n + 2$ are prime rather than, say, both having exactly two prime factors.

The bounded-gap methods escape this only partly: they show that among $k$ shifts $n + h_i$, at least two are prime for a positive proportion of the weighted $n$, without saying which two. That is enough for some gap of at most $h_k - h_1$, never for one specified gap. Even the generalised Elliott–Halberstam conjecture brings the bound down only to $6$.`,
        { by: 'hardy', after: 60 * 5 },
      ),
      turn(
        'Now that we have Maynard’s paper here: what exactly does his abstract claim?',
        r`Three things. A qualitative statement about tuples: {{cite:for each k, the prime k-tuples conjecture holds for a positive}} proportion of admissible $k$-tuples. Bounded gaps for any number of primes, $\liminf (p_{n+m} - p_n) < \infty$ for every $m$. And explicit bounds: {{cite:We also show that lim inf}} $(p_{n+1} - p_n) \le 600$, while {{cite:if we assume the Elliott-Halberstam conjecture}} the bounds become $12$ for consecutive primes and $600$ for $p_{n+2} - p_n$. The Polymath project's later optimisation of his method gave $246$ unconditionally.`,
        { by: 'hardy', after: 60 * 24 * 2, cites: true },
      ),
    ],
  }),

  /* 7. The linked source: turns in extras-seed.ts. */
  chat({
    key: 'basel',
    title: 'Euler’s Basel paper, linked from the test source',
    owner: 'razz',
    day: 4,
    turns: [],
  }),

  /* 8. Natural deduction, a truth table, and Lean. */
  chat({
    key: 'contraposition',
    title: 'Contraposition, in Fitch and in Lean',
    owner: 'razz',
    day: 8,
    turns: [
      turn(
        r`Give a Fitch proof of $\neg q \to \neg p$ from $p \to q$, and a truth table that shows the converse $q \to p$ is not equivalent to $p \to q$.`,
        r`Assume $\neg q$, then assume $p$ to reach a contradiction:

${fitch(`1 | p -> q          premise
2 | | ~q           assumption
3 | | | p          assumption
4 | | | q          ->E 1, 3
5 | | | ⊥          ~E 4, 2
6 | | ~p           ~I 3-5
7 | ~q -> ~p       ->I 2-6`)}

Only intuitionistically valid rules are used: $\neg I$ discharges $p$ after deriving $\bot$, which is what $\neg p$ means.

${truthTable('p -> q', '~q -> ~p', 'q -> p')}

The first two columns agree on every row, so $p \to q$ and its contrapositive are equivalent; the converse $q \to p$ differs when $p$ is false and $q$ true.`,
        { edited: true },
      ),
      turn(
        r`And the other direction, from $\neg q \to \neg p$ back to $p \to q$?`,
        r`That direction needs a classical rule. Assume $p$; if $\neg q$ held we would get $\neg p$, a contradiction, so $\neg\neg q$; to conclude $q$ we use reductio ad absurdum (equivalently, double-negation elimination):

${fitch(`1 | ~q -> ~p     premise
2 | | p          assumption
3 | | | ~q       assumption
4 | | | ~p       ->E 1, 3
5 | | | ⊥        ~E 2, 4
6 | | q          RAA 3-5
7 | p -> q       ->I 2-6`)}

Intuitionistically one gets only $p \to \neg\neg q$ from $\neg q \to \neg p$, which is why contraposition is an equivalence classically but only one of its directions holds constructively.`,
      ),
      turn(
        'Check both directions in Lean 4.',
        r`The first direction is constructive: from $\neg q$ and $p$, apply $h$ to get $q$ and then $\neg q$ to get ${ic('False')}.

${lean(`theorem contrapositive (p q : Prop) (h : p → q) : ¬q → ¬p := by
  intro hnq hp
  exact hnq (h hp)
/- goal 1
p q : Prop
h : p → q
⊢ ¬q → ¬p
-/
/- goal 2
p q : Prop
h : p → q
hnq : ¬q
hp : p
⊢ False
-/
/- goal 3
no goals
-/`)}

${ic('intro')} can take ${ic('hp')} because $\neg p$ is by definition $p \to \mathrm{False}$. The converse uses ${ic('by_contra')} (Mathlib), which turns the goal $q$ into ${ic('False')} with the hypothesis $\neg q$ and is justified by classical logic:

${lean(`theorem of_contrapositive (p q : Prop) (h : ¬q → ¬p) : p → q := by
  intro hp
  by_contra hnq
  exact h hnq hp
/- goal 1
p q : Prop
h : ¬q → ¬p
⊢ p → q
-/
/- goal 2
p q : Prop
h : ¬q → ¬p
hp : p
⊢ q
-/
/- goal 3
p q : Prop
h : ¬q → ¬p
hp : p
hnq : ¬q
⊢ False
-/
/- goal 4
no goals
-/`)}

Without Mathlib the same step is ${ic('exact Classical.byContradiction fun hnq => h hnq hp')}. ${ic('#print axioms of_contrapositive')} includes ${ic('Classical.choice')}, while ${ic('#print axioms contrapositive')} reports no axioms at all: the asymmetry of the two Fitch proofs, checked by Lean.`,
        { after: 12 },
      ),
    ],
    panels: [
      panel(
        'intuitionism-note',
        'note',
        'Which direction is constructive',
        [
          v(
            'razz',
            8,
            noteContent(r`## Contraposition

- $(p \to q) \to (\neg q \to \neg p)$: intuitionistic
- $(\neg q \to \neg p) \to (p \to q)$: needs double-negation elimination`),
          ),
        ],
        { trashed: { day: 2, by: 'razz' } },
      ),
    ],
  }),

  /* 9. A fused answer. */
  chat({
    key: 'fixed-points',
    title: 'Fixed points of a random permutation',
    owner: 'razz',
    day: 0,
    turns: [
      turn(
        r`What is the expected number of fixed points of a uniformly random permutation of $n$ elements, its variance, and its limiting distribution?`,
        fused(
          r`Let $F$ count the fixed points and write $F = \sum_{i=1}^n I_i$ with $I_i$ the indicator that $i$ is fixed. Each $I_i$ has probability $1/n$, so $\mathbb{E}F = 1$ for every $n$. [Support: A1, B1, C1]

For the variance, $\mathbb{E}[I_iI_j] = \frac{1}{n(n-1)}$ when $i \ne j$, so $\mathbb{E}F^2 = 1 + n(n-1)\cdot\frac{1}{n(n-1)} = 2$ and $\operatorname{Var}F = 1$ for every $n \ge 2$. [Support: A2, C2]

${'```'}disagreement
On: the variance of the number of fixed points
A2, C2: the variance is exactly 1 for n ≥ 2
B2: the variance is 1 − 1/n
Sided with: A2, C2
Why: the pairwise terms contribute n(n − 1) · 1/(n(n − 1)) = 1 exactly; 1 − 1/n is n times the variance of a single indicator, which ignores the positive correlation between indicators.
${'```'}

As $n \to \infty$, $F$ converges in distribution to a Poisson variable with mean $1$; in fact the first $n$ moments of $F$ equal those of Poisson(1) exactly. In particular the probability of no fixed point (a derangement) tends to $1/e \approx 0.3679$, and is $\sum_{k=0}^n (-1)^k/k!$ for each $n$. [Support: A3, B3, C3]`,
          [
            {
              provider: 'anthropic',
              model: 'claude-opus-5-5',
              text: r`1. By linearity, with indicators $I_i$ that $i$ is fixed, $\mathbb{E}F = n \cdot \frac1n = 1$.
2. Pairs of distinct points are both fixed with probability $\frac{1}{n(n-1)}$, so $\mathbb{E}F^2 = 2$ and the variance is $1$ for $n \ge 2$.
3. $F$ tends to Poisson(1); the derangement probability tends to $1/e$.`,
            },
            {
              provider: 'openai',
              model: 'gpt-6-astra',
              text: r`1. The expected number of fixed points is $1$, independent of $n$.
2. The variance is $n \cdot \frac1n(1 - \frac1n) = 1 - \frac1n$.
3. In the limit the count is Poisson with mean $1$, so $P(F = 0) \to e^{-1}$.`,
            },
            {
              provider: 'gemini',
              model: 'gemini-2.5-pro',
              text: r`1. $\mathbb{E}F = 1$ by linearity of expectation.
2. $\operatorname{Var}F = 1$ for $n \ge 2$, since $\operatorname{Cov}(I_i, I_j) = \frac{1}{n(n-1)} - \frac{1}{n^2} > 0$ and the covariances add exactly enough to make the variance $1$.
3. The distribution converges to Poisson(1); its first $n$ moments already agree with Poisson(1).`,
            },
          ],
          { provider: 'anthropic', model: 'claude-opus-5-5' },
        ),
      ),
    ],
  }),

  /* 10. Two people, a mention, and every kind of desk panel. */
  chat({
    key: 'punctured-torus',
    title: 'Simple closed geodesics on the punctured torus',
    owner: 'mirzakhani',
    project: 'geodesics',
    people: ['razz'],
    day: 7,
    stars: ['razz', 'mirzakhani'],
    turns: [
      turn(
        'State the growth theorem for simple closed geodesics, and check its exponent on the once-punctured torus.',
        r`Let $X$ be a complete hyperbolic surface of genus $g$ with $n$ cusps, and $s_X(L)$ the number of simple closed geodesics on $X$ of length at most $L$. Mirzakhani (Annals of Mathematics, 2008) proved

$$s_X(L) \sim n_X\, L^{6g-6+2n}, \qquad L \to \infty,$$

where $n_X = B(X)/b_{g,n}$: $B(X)$ is the Thurston measure of the measured laminations of length at most $1$ on $X$, and $b_{g,n}$ is the integral of $B$ over moduli space with respect to the Weil–Petersson volume. The exponent $6g - 6 + 2n$ is the dimension of the space of measured laminations.

**The once-punctured torus**, $(g, n) = (1, 1)$: the exponent is $6 - 6 + 2 = 2$, so $s_X(L)$ grows quadratically. This agrees with McShane and Rivin (1995): simple closed curves on the punctured torus correspond to slopes $p/q \in \mathbb{Q} \cup \{\infty\}$, that is to primitive vectors $(p, q)$ up to sign, and the length of the geodesic is comparable to a norm of $(p, q)$, so the count is that of primitive lattice points in a growing disc.

For comparison, all primitive closed geodesics, simple or not, number about $e^L/L$ (the prime geodesic theorem); the simple ones are a vanishing, polynomially small part of them.`,
        { by: 'mirzakhani' },
      ),
      turn(
        r`Here is the flat analogue I tried: on the square torus the simple closed geodesics are the primitive vectors up to sign. Is the constant $3/\pi$ right?`,
        r`Yes. Lattice points in the disc of radius $L$ number about $\pi L^2$, and the primitive ones have density $1/\zeta(2) = 6/\pi^2$ among them, so

$$\#\{(p, q) \text{ primitive} : p^2 + q^2 \le L^2\} \sim \frac{6}{\pi^2}\,\pi L^2 = \frac{6L^2}{\pi},$$

and counting up to sign halves it: $3L^2/\pi$. The second version of your script agrees:

${table({
  caption: 'Simple closed geodesics of the square torus of length at most L',
  columns: [
    'L',
    'All lattice points, up to sign',
    'πL²/2',
    'Primitive, up to sign',
    '3L²/π',
  ],
  rows: flat.map((x) => [
    x.L,
    x.all,
    sig((Math.PI * x.L * x.L) / 2, 7),
    x.primitive,
    sig((3 * x.L * x.L) / Math.PI, 7),
  ]),
})}

The first version counted every lattice point, which gives $\pi L^2/2$; the ratio of the two columns tends to $6/\pi^2 \approx 0.6079$. On a hyperbolic punctured torus the count is quadratic too, but the constant is no longer $3/\pi$: it is Mirzakhani's $n_X$, which depends on the shape of $X$.`,
        { panels: [{ key: 'flat-count' }], after: 60 * 3 },
      ),
      turn(
        r`@razz the identity behind my volume recursion is McShane's. Can you put it on the board next to the pants decomposition, and say how it turns into a volume?`,
        r`McShane's identity (1998): on every complete hyperbolic once-punctured torus,

$$\sum_{\gamma} \frac{1}{1 + e^{\ell(\gamma)}} = \frac{1}{2},$$

the sum over all simple closed geodesics $\gamma$. The left side depends on the hyperbolic structure term by term, but the total does not.

Mirzakhani generalised it to surfaces with geodesic boundary of lengths $L_1, \dots, L_n$, where the right side becomes the boundary length $L_1$ and each term is an explicit function of the lengths of the boundary and of the pants that $\gamma$ cuts off. Integrating the identity over the moduli space $\mathcal{M}_{g,n}(L)$ and unfolding each sum over the mapping class group orbit of $\gamma$ expresses $L_1 V_{g,n}(L)$ through volumes of moduli spaces of simpler surfaces. The recursion shows that $V_{g,n}(L)$ is a polynomial in $L_1^2, \dots, L_n^2$ of degree $3g - 3 + n$. For the one-holed torus it gives

$$V_{1,1}(L) = \frac{L^2 + 4\pi^2}{24},$$

in the normalisation that does not divide by the elliptic involution (with it, half that), so $V_{1,1}(0) = \pi^2/6$.`,
        { by: 'mirzakhani', after: 60 * 22 },
      ),
    ],
    panels: [
      panel('pants-board', 'whiteboard', 'Genus two, cut into pants', [
        v(
          'mirzakhani',
          7,
          boardContent([
            boardShape(
              'circle',
              { x: 120, y: 200 },
              { x: 760, y: 480 },
              { color: '#1f2937', width: 3 },
            ),
            boardShape('circle', { x: 230, y: 315 }, { x: 350, y: 365 }),
            boardShape('circle', { x: 530, y: 315 }, { x: 650, y: 365 }),
            boardShape(
              'circle',
              { x: 278, y: 202 },
              { x: 302, y: 316 },
              { color: '#dc2626' },
            ),
            boardShape(
              'circle',
              { x: 578, y: 202 },
              { x: 602, y: 316 },
              { color: '#dc2626' },
            ),
            boardShape(
              'circle',
              { x: 425, y: 202 },
              { x: 455, y: 478 },
              { color: '#2563eb', dash: [6, 4] },
            ),
            boardLatex(250, 150, String.raw`\alpha_1`, { color: '#dc2626' }),
            boardLatex(550, 150, String.raw`\alpha_2`, { color: '#dc2626' }),
            boardLatex(470, 500, String.raw`\alpha_3`, { color: '#2563eb' }),
            boardLatex(
              140,
              570,
              String.raw`3g - 3 = 3 \text{ curves}, \quad 2g - 2 = 2 \text{ pairs of pants}`,
            ),
            boardText(
              140,
              630,
              'Cutting along the three curves leaves two pairs of pants.',
              { fontSize: 16, italic: true },
            ),
          ]),
        ),
        v(
          'razz',
          6,
          boardContent([
            boardShape(
              'circle',
              { x: 120, y: 200 },
              { x: 760, y: 480 },
              { color: '#1f2937', width: 3 },
            ),
            boardShape('circle', { x: 230, y: 315 }, { x: 350, y: 365 }),
            boardShape('circle', { x: 530, y: 315 }, { x: 650, y: 365 }),
            boardShape(
              'circle',
              { x: 278, y: 202 },
              { x: 302, y: 316 },
              { color: '#dc2626' },
            ),
            boardShape(
              'circle',
              { x: 578, y: 202 },
              { x: 602, y: 316 },
              { color: '#dc2626' },
            ),
            boardShape(
              'circle',
              { x: 425, y: 202 },
              { x: 455, y: 478 },
              { color: '#2563eb', dash: [6, 4] },
            ),
            boardLatex(250, 150, String.raw`\alpha_1`, { color: '#dc2626' }),
            boardLatex(550, 150, String.raw`\alpha_2`, { color: '#dc2626' }),
            boardLatex(470, 500, String.raw`\alpha_3`, { color: '#2563eb' }),
            boardLatex(
              140,
              570,
              String.raw`3g - 3 = 3 \text{ curves}, \quad 2g - 2 = 2 \text{ pairs of pants}`,
            ),
            boardText(
              140,
              630,
              'Cutting along the three curves leaves two pairs of pants.',
              { fontSize: 16, italic: true },
            ),
            boardText(140, 700, 'McShane (1998), once-punctured torus:', {
              fontSize: 16,
            }),
            boardLatex(
              140,
              740,
              String.raw`\sum_{\gamma \text{ simple}} \frac{1}{1 + e^{\ell(\gamma)}} = \frac{1}{2}`,
            ),
          ]),
        ),
      ]),
      panel('growth-note', 'note', 'Counting simple closed geodesics', [
        v(
          'mirzakhani',
          7,
          noteContent(r`# Counting simple closed geodesics

$$s_X(L) \sim n_X\, L^{6g-6+2n}$$

- Closed surface of genus $2$: exponent $6$
- Once-punctured torus: exponent $2$
- All primitive closed geodesics: about $e^L/L$`),
        ),
        v(
          'razz',
          6,
          noteContent(r`# Counting simple closed geodesics

$$s_X(L) \sim n_X\, L^{6g-6+2n}$$

- Closed surface of genus $2$: exponent $6$
- Once-punctured torus: exponent $2$
- All primitive closed geodesics: about $e^L/L$

## The flat check

On the square torus the simple closed geodesics are the primitive vectors up to sign, and there are about $3L^2/\pi$ of length at most $L$: ${flat[1].primitive} at $L = 100$ against $${sig((3 * 100 * 100) / Math.PI, 6)}$.`),
        ),
      ]),
      panel(
        'collar-graph',
        'graph',
        'Collar width of a simple closed geodesic',
        [
          v(
            'razz',
            6,
            graphContent(
              [0, 6, 0, 4],
              ['y = ln(1/sinh(x/2) + sqrt(1/sinh(x/2)^2 + 1))'],
            ),
          ),
          v(
            'mirzakhani',
            5,
            graphContent(
              [0, 6, 0, 4],
              [
                'y = ln(1/sinh(x/2) + sqrt(1/sinh(x/2)^2 + 1))',
                { text: 'y = 2exp(-x/2)', hue: 'amber' },
              ],
            ),
          ),
        ],
      ),
      panel('flat-count', 'code', 'flat_count.py', [
        v(
          'razz',
          6,
          codeContent(
            'python',
            `from math import pi


def count(L):
    """Lattice points (p, q) other than 0 with p^2 + q^2 <= L^2, up to sign."""
    n = sum(1 for p in range(-L, L + 1) for q in range(-L, L + 1)
            if (p, q) != (0, 0) and p * p + q * q <= L * L)
    return n // 2


for L in (10, 100, 1000):
    print(L, count(L), pi * L * L / 2)
`,
          ),
        ),
        v(
          'razz',
          6,
          codeContent(
            'python',
            `from math import gcd, pi


def simple_closed(L):
    """Simple closed geodesics of the square torus of length at most L: primitive vectors (gcd 1), up to sign."""
    n = sum(1 for p in range(-L, L + 1) for q in range(-L, L + 1)
            if gcd(p, q) == 1 and p * p + q * q <= L * L)
    return n // 2


for L in (10, 100, 1000):
    print(L, simple_closed(L), 3 * L * L / pi)
`,
          ),
        ),
      ]),
    ],
  }),

  /* In the trash: one of the tester's own chats, three days from being deleted for good. */
  chat({
    key: 'basel-scratch',
    title: 'Scratch: the Basel problem',
    owner: 'razz',
    day: 28,
    trashed: { day: 27 },
    turns: [
      turn(
        r`Partial sums of $\sum 1/n^2$ for $N = 10, 100, 1000$?`,
        r`${basel.map(([n, s]) => `$\\sum_{n \\le ${n}} 1/n^2 = ${s}$`).join(', ')}, against $\pi^2/6 = ${(Math.PI ** 2 / 6).toFixed(7)}$. The error after $N$ terms lies between $\frac{1}{N+1}$ and $\frac{1}{N}$, so each further decimal place costs ten times as many terms.`,
      ),
    ],
  }),

  /* Inside the trashed project. */
  chat({
    key: 'halting',
    title: 'The halting problem and a reduction',
    owner: 'razz',
    project: 'computability',
    people: ['turing'],
    day: 20,
    turns: [
      turn(
        'Prove the halting problem is undecidable, then reduce it to the question whether a program ever prints hello.',
        r`**Undecidability.** Suppose a program $H(p, x)$ always halts and answers whether program $p$ halts on input $x$. Build $D(p)$: run $H(p, p)$; if it says "halts", loop forever; otherwise halt. Then $D(D)$ halts if and only if $H(D, D)$ says it does not, a contradiction. So no such $H$ exists.

**Reduction.** Given $p$ and $x$, build $p'$ that first runs $p$ on $x$ with all of $p$'s output suppressed, and then prints "hello". Then $p'$ prints "hello" if and only if $p$ halts on $x$. The map $(p, x) \mapsto p'$ is computable, so a decider for "prints hello" would decide halting.

${mermaid(`flowchart LR
  A["(p, x)"] --> B["Build p': run p on x silently, then print hello"]
  B --> C{"Decider for: does p' print hello?"}
  C -->|yes| D["p halts on x"]
  C -->|no| E["p does not halt on x"]`)}

The direction matters: halting is reduced *to* the new problem, so the new problem is at least as hard. This is the pattern behind Rice's theorem: every non-trivial property of the function a program computes is undecidable.`,
      ),
    ],
  }),

  /* Lise Meitner's chat: where her paper read and her recording failed (operations-seed.ts). */
  chat({
    key: 'fission',
    title: 'Energy released in the fission of uranium',
    owner: 'meitner',
    day: 2,
    turns: [
      turn(
        'Estimate the energy released when a uranium nucleus splits into two fragments of about equal size.',
        r`Two estimates, as Meitner and Frisch made them in 1939.

**From the electric repulsion.** Split $^{236}\mathrm{U}$ ($Z = 92$) into two nuclei with $Z = 46$ and $A = 118$, each of radius $R = r_0A^{1/3}$ with $r_0 = 1.2$ fm, so $R \approx 5.89$ fm. Touching, their centres are $11.8$ fm apart, and with $e^2/4\pi\varepsilon_0 = 1.44$ MeV fm the Coulomb energy is

$$E \approx \frac{1.44 \times 46^2}{11.8}\ \text{MeV} \approx 259\ \text{MeV},$$

all of which becomes kinetic energy as they fly apart. It overestimates, because real fragments are unequal (mass numbers near $95$ and $140$) and deformed, so they separate from farther apart.

**From the binding energies.** The binding energy per nucleon is about $7.6$ MeV near $A = 236$ and about $8.5$ MeV near $A = 118$, so splitting releases about $236 \times 0.9 \approx 210$ MeV.

The measured energy is about $200$ MeV per fission, some $170$ MeV of it as kinetic energy of the fragments. That is $0.21$ atomic mass units, about a fifth of the mass of a proton, which is how Meitner put it from the packing fractions.`,
      ),
    ],
  }),
];

const seen = new Set<string>();
for (const c of CHATS) {
  if (seen.has(c.key)) throw new Error(`Two chats share the key ${c.key}.`);
  seen.add(c.key);
}
