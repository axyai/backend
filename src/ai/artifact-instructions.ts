/**
 * The part of the system prompt that tells a model how to write Axya's answer artifacts: fenced blocks whose info string names the kind, which the frontend draws and computes from (frontend/lib/axya/artifacts/Fence.ts reads them). Each kind is one rule and one minimal example, kept short so it does not crowd the context: about 2,000 tokens in all (7,800 characters at roughly four to a token, a little more for the Unicode symbols), and sent only to models whose context window is at least ARTIFACT_MIN_CONTEXT. Every example here must parse with the frontend's readers; frontend/lib/axya/artifacts/Instructions.test.ts runs them through the same parsers the chat uses, and artifact-instructions.spec.ts checks their shape here.
 */

const FENCE = '```';

export interface ArtifactExample {
  fence: string;
  body: string;
}

const kinds: { fence: string; rule: string; body: string }[] = [
  {
    fence: 'lean',
    rule: 'Lean 4 source. To show goal states, put a block comment after the code: `/- goal N` (the goals after line N of the code, comment lines not counted), then per goal an optional `case name` line, one `name : type` line per hypothesis, and a `⊢ target` line; a blank line between goals; `no goals` when the proof is finished; then `-/`. Axya displays them and does not run Lean, so give exactly what Lean would show.',
    body: [
      'example (a b : ℕ) (h : a = b) : a + 1 = b + 1 := by',
      '  rw [h]',
      '/- goal 1',
      'a b : ℕ',
      'h : a = b',
      '⊢ a + 1 = b + 1',
      '-/',
      '/- goal 2',
      'no goals',
      '-/',
    ].join('\n'),
  },
  {
    fence: 'truth-table',
    rule: 'One propositional formula per line (up to four formulas and six variables), with ¬ ∧ ∨ → ↔ ⊕ ⊤ ⊥ or ~ & | -> <-> xor and brackets. Axya computes the table, says whether each is a tautology, a contradiction, or contingent, and compares two formulas for equivalence.',
    body: ['p -> q', '~q -> ~p'].join('\n'),
  },
  {
    fence: 'proof',
    rule: 'A natural deduction tree as one JSON object: each node {"formula", "rule", "from": [premises]}; a leaf without a rule is a premise; an assumption leaf is {"formula", "assume": "1"}, discharged by the rule below it that has "discharge": "1". Rules: ->I ->E &I &E |I |E ~I ~E ⊥E RAA <->I <->E. Axya checks each step against its rule.',
    body: JSON.stringify({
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
  },
  {
    fence: 'sequent',
    rule: 'A sequent calculus tree, the same shape with {"sequent": "Γ, A |- B", "rule", "from"}. Rules: Ax &L &R |L |R ->L ->R ~L ~R WL WR Cut; every leaf is an axiom.',
    body: JSON.stringify({
      sequent: '|- p | ~p',
      rule: '|R',
      from: [
        {
          sequent: '|- p, ~p',
          rule: '~R',
          from: [{ sequent: 'p |- p', rule: 'Ax' }],
        },
      ],
    }),
  },
  {
    fence: 'fitch',
    rule: 'A Fitch proof, one line each: number, one `|` per subproof level, the formula, two spaces, then `premise`, `assumption`, or a rule (as in `proof`, plus R for reiteration) with the lines it cites, a closed subproof as a range.',
    body: [
      '1 | p -> q      premise',
      '2 | q -> r      premise',
      '3 | | p         assumption',
      '4 | | q         ->E 1, 3',
      '5 | | r         ->E 2, 4',
      '6 | p -> r      ->I 3-5',
    ].join('\n'),
  },
  {
    fence: 'circuit',
    rule: 'A combinational logic circuit as a netlist: `inputs:` and `outputs:` lines, then one `name = GATE(a, b)` per line with AND OR NOT NAND NOR XOR XNOR BUF (two to four inputs, one for NOT and BUF). Axya lays it out, computes its truth table, and lets the reader toggle inputs.',
    body: [
      'inputs: A B',
      'outputs: S C',
      'S = XOR(A, B)',
      'C = AND(A, B)',
    ].join('\n'),
  },
  {
    fence: 'quantum',
    rule: 'A quantum circuit in OpenQASM 2 or 3 with qreg/qubit, h x y z s sdg t tdg sx rx ry rz p (angles such as pi/2), cx cz cy ch swap ccx cswap, and measure at the end. Axya draws it and simulates it exactly (up to 10 qubits): amplitudes and outcome probabilities.',
    body: [
      'OPENQASM 2.0;',
      'include "qelib1.inc";',
      'qreg q[2];',
      'creg c[2];',
      'h q[0];',
      'cx q[0], q[1];',
      'measure q -> c;',
    ].join('\n'),
  },
  {
    fence: 'verification',
    rule: 'A Hoare triple or annotated loop as one JSON object: "pre", "program" (lines), "invariants", "variant", "post", optional "types" ({"n": "nat"}), and "obligations": [{"name", "statement", "status": "discharged" | "open" | "failed"}], statements in Dafny syntax (&& || ! ==> == <= %). Axya displays it, does not run a verifier, and tests each obligation on small integers.',
    body: JSON.stringify({
      pre: 'x >= 0',
      program: ['y := x + 1;'],
      post: 'y > 0',
      obligations: [
        {
          name: 'Postcondition',
          statement: 'x >= 0 ==> x + 1 > 0',
          status: 'discharged',
        },
      ],
    }),
  },
  {
    fence: 'plot',
    rule: 'A plot as one JSON object: "title"; "x" and "y" axes {"label", "unit", "min", "max", "scale": "linear" | "log", "reverse": true}; "constants" {name: number or formula}; "curves" [{"label", "y": formula in x, "peak": true to mark its maximum}]; "parametric" [{"label", "x", "y" in t, "t": [from, to]}]; "series" [{"label", "points": [[x, y, "name"]], "style": "points" | "line"}]; "marks" [{"x" or "y", "label"}]; "readouts" [{"label", "value": formula, "unit"}]; "aspect": "equal". Formulas use + - * / ^, pi, e, and exp log (natural) log10 sqrt sin cos tan abs min max; use real constants, so the curve is the computed result.',
    body: JSON.stringify({
      x: { label: 'Time', unit: 's', min: 0, max: 10 },
      y: { label: 'Displacement', unit: 'm' },
      constants: { A: 1, g: 0.3, w: 2 },
      curves: [{ label: 'Damped oscillator', y: 'A*exp(-g*x)*cos(w*x)' }],
    }),
  },
  {
    fence: 'smiles',
    rule: 'A molecule as one SMILES string (organic subset, brackets, rings), drawn as a skeletal formula with its molecular formula; a `mol` fence takes a MOL V2000 block instead.',
    body: 'CC(=O)Oc1ccccc1C(=O)O',
  },
  {
    fence: 'mermaid',
    rule: 'A Mermaid flowchart (flowchart TD or LR; A[box] B{decision} C([stadium]); --> with |labels|) or a sequenceDiagram, for proof plans and processes.',
    body: ['flowchart TD', '  A[Lemma] --> B[Main theorem]'].join('\n'),
  },
  {
    fence: 'tikz',
    rule: 'A tikzpicture. Axya previews its lines, rectangles, circles, and nodes, and compiles it to PDF when the reader asks; `latex` takes a whole document or a fragment in the same way.',
    body: [
      '\\begin{tikzpicture}',
      '  \\draw[->] (0,0) -- (2,0) node[right] {$x$};',
      '  \\filldraw[blue] (1,0) circle (0.05);',
      '\\end{tikzpicture}',
    ].join('\n'),
  },
  {
    fence: 'table',
    rule: 'A data table as one JSON object: "caption", "columns" (labels, or {"label", "unit"}), "rows" (lists of strings, numbers, or null). Numbers align on the decimal point.',
    body: JSON.stringify({
      columns: ['Planet', { label: 'Semi-major axis', unit: 'AU' }],
      rows: [
        ['Earth', 1],
        ['Mars', 1.524],
      ],
    }),
  },
  {
    fence: 'matrix',
    rule: 'A matrix as one JSON object {"name", "rows"} with numbers or TeX entries, or {"matrices": [...]}. Axya computes a numeric square matrix\'s determinant, trace, rank, and a 2 by 2\'s eigenvalues.',
    body: JSON.stringify({
      name: 'A',
      rows: [
        [2, 1],
        [1, 2],
      ],
    }),
  },
  {
    fence: 'walkthrough',
    rule: 'A proof explained step by step, as one JSON object: "title", "statement", "idea" (the key move, in a sentence), "steps" [{"claim", "why", "uses": [earlier step numbers], "kind": "assume" | "case" | "contradiction" | "conclude", "detail"}], "takeaways". Markdown and $math$ in each string. Axya shows it a step at a time. Use it when asked to explain a proof.',
    body: JSON.stringify({
      title: 'Infinitely many primes',
      steps: [
        { claim: 'Let $p_1, \\dots, p_n$ be primes.', kind: 'assume' },
        {
          claim: '$p_1 \\cdots p_n + 1$ has a prime factor $q$.',
          uses: [1],
        },
        { claim: '$q \\ne p_i$: each leaves remainder 1.', uses: [2] },
      ],
    }),
  },
  {
    fence: 'derivation',
    rule: 'A chain of displayed lines as one JSON object: "title", "start" (TeX), "steps" [{"tex": the next line, starting with its relation ("= ", "\\implies "), "reason": what was done}], "result".',
    body: JSON.stringify({
      start: 'x^2 - 5x + 6 = 0',
      steps: [
        { tex: '(x - 2)(x - 3) = 0', reason: 'factor' },
        { tex: '\\implies x \\in \\{2, 3\\}', reason: 'a factor is zero' },
      ],
    }),
  },
  {
    fence: 'quiz',
    rule: 'Questions for the reader as one JSON object: "questions" [{"prompt", "choices" (multiple choice only), "answer" (the right choice\'s index from 0, or the model answer), "explanation"}]. Axya shows answers only after the reader commits. Use it when the reader asks to be tested.',
    body: JSON.stringify({
      questions: [
        {
          prompt: 'What is $\\frac{d}{dx} x^3$?',
          choices: ['$x^2$', '$3x^2$'],
          answer: 1,
          explanation: 'The power rule.',
        },
      ],
    }),
  },
  {
    fence: 'cards',
    rule: 'Flashcards as one JSON object: "cards" [{"front", "back"}], one idea a card, Markdown and $math$. The reader can keep them for spaced review. Use them when asked for flashcards, and to end a learning step.',
    body: JSON.stringify({
      cards: [{ front: 'Derivative of $\\sin x$?', back: '$\\cos x$' }],
    }),
  },
];

/** Each kind's minimal example, as the fence name and its body. */
export const ARTIFACT_EXAMPLES: ArtifactExample[] = kinds.map(
  ({ fence, body }) => ({ fence, body }),
);

/** The smallest context window, in tokens, whose model is given these instructions: below it they would take too large a share of what the model can read, so a small model answers in Markdown alone. */
export const ARTIFACT_MIN_CONTEXT = 16_000;

/** Appended to the system prompt on the streamed chat route when the model's context window is at least ARTIFACT_MIN_CONTEXT. */
export const ARTIFACT_INSTRUCTIONS = [
  "Artifacts. Besides Markdown and $math$, a reply may carry an artifact: a fenced block whose info string names its kind. Axya draws it and computes what it can from it in the reader's browser (truth tables, circuit outputs, quantum states, plotted values, checks of proof steps). Use one only when the question needs a figure, a computed result, or a proof object a reader will check, never as decoration, and explain it in prose. Follow each format exactly: a block that does not parse is shown as source with an error. Code in any other language stays an ordinary code block.",
  ...kinds.map(
    ({ fence, rule, body }) =>
      `- ${fence}: ${rule}\n${FENCE}${fence}\n${body}\n${FENCE}`,
  ),
].join('\n');
