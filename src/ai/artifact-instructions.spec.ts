import {
  ARTIFACT_EXAMPLES,
  ARTIFACT_INSTRUCTIONS,
  ARTIFACT_MIN_CONTEXT,
} from './artifact-instructions';
import { localAnswer } from './local-model';
import {
  LOCAL_ARTIFACT_ANSWERS,
  localArtifactAnswer,
} from './local-model-artifacts';

/* The frontend reads these blocks with its own parsers (frontend/lib/axya/artifacts/Instructions.test.ts runs every example and every scripted answer through them). This spec mirrors the shape of each kind on the backend, so a change here that would break the frontend's reading is caught in this repository too. */

const FENCE = '```';
const jsonKinds = [
  'proof',
  'sequent',
  'verification',
  'plot',
  'table',
  'matrix',
  'walkthrough',
  'derivation',
  'quiz',
  'cards',
];
const knownKinds = [
  ...jsonKinds,
  'lean',
  'truth-table',
  'fitch',
  'circuit',
  'quantum',
  'smiles',
  'mol',
  'mermaid',
  'tikz',
  'latex',
];

/** The fenced blocks of a Markdown text, as fence name and body. */
function fences(
  text: string,
): { fence: string; body: string; closed: boolean }[] {
  const out: { fence: string; body: string; closed: boolean }[] = [];
  const lines = text.split('\n');
  for (let at = 0; at < lines.length; at += 1) {
    const open = /^```([\w-]+)\s*$/.exec(lines[at]);
    if (!open) continue;
    const end = lines.findIndex(
      (line, index) => index > at && line.trim() === FENCE,
    );
    out.push({
      fence: open[1],
      body: lines.slice(at + 1, end < 0 ? undefined : end).join('\n'),
      closed: end > at,
    });
    if (end > at) at = end;
  }
  return out;
}

/** The mirrored check of one block's shape. */
function shapeProblem(fence: string, body: string): string | null {
  if (!knownKinds.includes(fence)) return `${fence} is not an artifact kind`;
  if (!body.trim()) return 'empty body';
  if (jsonKinds.includes(fence)) {
    let value: unknown;
    try {
      value = JSON.parse(body);
    } catch {
      return 'not JSON';
    }
    if (!value || typeof value !== 'object' || Array.isArray(value))
      return 'not a JSON object';
    const record = value as Record<string, unknown>;
    if (fence === 'proof' && typeof record.formula !== 'string')
      return 'proof without formula';
    if (fence === 'sequent' && typeof record.sequent !== 'string')
      return 'sequent without sequent';
    if (
      fence === 'plot' &&
      !record.curves &&
      !record.parametric &&
      !record.series
    )
      return 'plot draws nothing';
    if (
      fence === 'table' &&
      (!Array.isArray(record.columns) || !Array.isArray(record.rows))
    )
      return 'table without columns and rows';
    if (
      fence === 'matrix' &&
      !Array.isArray(record.rows) &&
      !Array.isArray(record.matrices)
    )
      return 'matrix without rows';
    if (fence === 'walkthrough')
      return Array.isArray(record.steps) &&
        record.steps.length > 0 &&
        record.steps.every(
          (step: unknown) =>
            !!step &&
            typeof (step as Record<string, unknown>).claim === 'string',
        )
        ? null
        : 'walkthrough without claimed steps';
    if (fence === 'derivation')
      return typeof record.start === 'string' && Array.isArray(record.steps)
        ? null
        : 'derivation without start and steps';
    if (fence === 'cards')
      return Array.isArray(record.cards) && record.cards.length > 0
        ? null
        : 'cards without cards';
    if (fence === 'quiz')
      return Array.isArray(record.questions) && record.questions.length > 0
        ? null
        : 'quiz without questions';
    return null;
  }
  if (fence === 'circuit') {
    const lines = body.split('\n').filter((line) => line.trim());
    const bad = lines.find(
      (line) =>
        !/^(inputs?|outputs?)\s*:/i.test(line) &&
        !/^\w+\s*=\s*(AND|OR|NOT|NAND|NOR|XOR|XNOR|BUF)\s*\([\w\s,]+\)$/.test(
          line,
        ),
    );
    return bad ? `netlist line not read: ${bad}` : null;
  }
  if (fence === 'quantum')
    return /qreg|qubit\[|qubit\s/.test(body) ? null : 'no qubits declared';
  if (fence === 'fitch')
    return body
      .split('\n')
      .every((line) => /^\d+ (\| )+\S.*?(\s{2,}|\t)\S/.test(line))
      ? null
      : 'a Fitch line lacks its justification';
  if (fence === 'lean')
    return (body.match(/\/-/g) ?? []).length ===
      (body.match(/-\//g) ?? []).length
      ? null
      : 'unclosed goal comment';
  if (fence === 'tikz')
    return /\\begin\{tikzpicture\}[\s\S]*\\end\{tikzpicture\}/.test(body)
      ? null
      : 'no tikzpicture';
  return null;
}

describe('artifact instructions', () => {
  it('teaches every kind with one example that has the right shape', () => {
    const kinds = ARTIFACT_EXAMPLES.map((example) => example.fence);
    expect(new Set(kinds).size).toBe(kinds.length);
    for (const kind of [
      'lean',
      'truth-table',
      'proof',
      'sequent',
      'fitch',
      'circuit',
      'quantum',
      'verification',
      'plot',
      'smiles',
      'mermaid',
      'tikz',
      'table',
      'matrix',
      'walkthrough',
      'derivation',
      'quiz',
      'cards',
    ])
      expect(kinds).toContain(kind);
    for (const example of ARTIFACT_EXAMPLES)
      expect([
        example.fence,
        shapeProblem(example.fence, example.body),
      ]).toEqual([example.fence, null]);
  });

  it('puts each example in the prompt as a closed fence', () => {
    const blocks = fences(ARTIFACT_INSTRUCTIONS);
    expect(blocks.map((block) => block.fence)).toEqual(
      ARTIFACT_EXAMPLES.map((example) => example.fence),
    );
    expect(blocks.every((block) => block.closed)).toBe(true);
  });

  it('stays short enough not to crowd the context', () => {
    expect(ARTIFACT_INSTRUCTIONS.length).toBeLessThan(9000);
    // At roughly four characters a token, the instructions stay under an eighth of the smallest context they are sent to.
    expect(ARTIFACT_INSTRUCTIONS.length / 4).toBeLessThan(
      ARTIFACT_MIN_CONTEXT / 8,
    );
  });
});

describe('scripted artifact answers', () => {
  it('answers each word with closed, well-shaped blocks', () => {
    for (const [word, answer] of Object.entries(LOCAL_ARTIFACT_ANSWERS)) {
      const blocks = fences(answer);
      expect(blocks.length).toBeGreaterThan(0);
      for (const block of blocks) {
        expect([word, block.fence, block.closed]).toEqual([
          word,
          block.fence,
          true,
        ]);
        if (word !== 'broken' && word !== 'artifacts')
          expect([
            word,
            block.fence,
            shapeProblem(block.fence, block.body),
          ]).toEqual([word, block.fence, null]);
      }
    }
  });

  it('is chosen by its word, in any case, and says no model was called', () => {
    expect(localArtifactAnswer('Show me a [Quantum] circuit')).toContain(
      '```quantum',
    );
    expect(localArtifactAnswer('Show me a [quantum] circuit')).toContain(
      'Local test model: no model was called.',
    );
    expect(localArtifactAnswer('An ordinary question')).toBeNull();
    expect(
      localAnswer({
        question: '[lean] prove it',
        historyCount: 0,
        pdfCount: 0,
      }),
    ).toContain('```lean');
    expect(
      localAnswer({ question: 'hello', historyCount: 0, pdfCount: 0 }),
    ).toContain('You asked');
  });

  it('carries every kind in the answer with all of them', () => {
    const kinds = new Set(
      fences(LOCAL_ARTIFACT_ANSWERS.artifacts).map((block) => block.fence),
    );
    for (const kind of knownKinds)
      expect([kind, kinds.has(kind)]).toEqual([kind, true]);
  });
});
