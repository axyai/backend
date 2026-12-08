import type { PrismaService } from '../../prisma/prisma.service';
import {
  LearnerModel,
  auditInput,
  auditSystem,
  parseAudit,
  extractorInput,
  extractorSystem,
  parseExtraction,
} from './learner-model';

/* The learner's model over an in-memory stand-in for its three tables. */

type Prop = { id: string; user_id: string; text: string; updated_at: Date };
type Evidence = {
  proposition_id: string;
  user_id: string;
  signal: string;
  kind: string;
  note: string;
  chat_id: string | null;
  message_id: string | null;
  created_at: Date;
};
type Chain = {
  id?: string;
  user_id: string;
  premise_ids: string[];
  conclusion_id: string;
};

function store() {
  const props: Prop[] = [];
  const evidence: Evidence[] = [];
  const chains: Chain[] = [];
  let n = 0;
  const inList = (value: unknown, row: Record<string, unknown>, key: string) =>
    value && typeof value === 'object' && 'in' in value
      ? (value as { in: string[] }).in.includes(row[key] as string)
      : row[key] === value;
  const match = (
    row: Record<string, unknown>,
    where: Record<string, unknown>,
  ) => Object.entries(where).every(([key, value]) => inList(value, row, key));
  const prisma = {
    proposition: {
      findMany: ({
        where,
        take,
      }: {
        where: Record<string, unknown>;
        take?: number;
      }) =>
        Promise.resolve(
          props
            .filter((row) => match(row, where))
            .sort((a, b) => b.updated_at.getTime() - a.updated_at.getTime())
            .slice(0, take ?? Infinity)
            .map((row) => ({ ...row })),
        ),
      create: ({ data }: { data: { user_id: string; text: string } }) => {
        const row = {
          id: `prop-${++n}`,
          ...data,
          updated_at: new Date(1_000 + n),
        };
        props.push(row);
        return Promise.resolve({ id: row.id });
      },
      updateMany: ({ where }: { where: Record<string, unknown> }) => {
        const hit = props.filter((row) => match(row, where));
        hit.forEach((row) => (row.updated_at = new Date(5_000 + ++n)));
        return Promise.resolve({ count: hit.length });
      },
      update: ({
        where,
        data,
      }: {
        where: { id: string };
        data: { text: string };
      }) => {
        Object.assign(
          props.find((row) => row.id === where.id)!,
          data,
        );
        return Promise.resolve({});
      },
      delete: ({ where }: { where: { id: string } }) => {
        props.splice(
          props.findIndex((row) => row.id === where.id),
          1,
        );
        return Promise.resolve({});
      },
      count: ({ where }: { where: Record<string, unknown> }) =>
        Promise.resolve(props.filter((row) => match(row, where)).length),
    },
    propositionChain: {
      createMany: ({ data }: { data: Chain[] }) => {
        chains.push(...data.map((row) => ({ id: `chain-${++n}`, ...row })));
        return Promise.resolve({ count: data.length });
      },
      findMany: ({
        where,
      }: {
        where: {
          user_id: string;
          OR?: Array<{ conclusion_id?: string; premise_ids?: { has: string } }>;
        };
      }) =>
        Promise.resolve(
          chains
            .filter((row) => row.user_id === where.user_id)
            .filter(
              (row) =>
                !where.OR ||
                where.OR.some((or) =>
                  or.conclusion_id
                    ? row.conclusion_id === or.conclusion_id
                    : row.premise_ids.includes(or.premise_ids!.has),
                ),
            )
            .map((row) => ({ ...row })),
        ),
      update: ({
        where,
        data,
      }: {
        where: { id: string };
        data: Partial<Chain>;
      }) => {
        Object.assign(
          chains.find((row) => row.id === where.id)!,
          data,
        );
        return Promise.resolve({});
      },
    },
    propositionEvidence: {
      createMany: ({ data }: { data: Omit<Evidence, 'created_at'>[] }) => {
        data.forEach((row) =>
          evidence.push({ ...row, created_at: new Date(1_000 + ++n) }),
        );
        return Promise.resolve({ count: data.length });
      },
      findMany: ({ where }: { where: Record<string, unknown> }) =>
        Promise.resolve(
          evidence
            .filter((row) => match(row, where))
            .sort((a, b) => a.created_at.getTime() - b.created_at.getTime()),
        ),
      updateMany: ({
        where,
        data,
      }: {
        where: { proposition_id: string };
        data: { proposition_id: string };
      }) => {
        const hit = evidence.filter(
          (row) => row.proposition_id === where.proposition_id,
        );
        hit.forEach((row) => (row.proposition_id = data.proposition_id));
        return Promise.resolve({ count: hit.length });
      },
    },
    $transaction: <T>(work: (tx: unknown) => Promise<T>) => work(prisma),
  };
  return {
    prisma: prisma as unknown as PrismaService,
    props,
    evidence,
    chains,
  };
}

describe('reading a learning turn into the learner’s model', () => {
  it('composes the extractor’s prompt and shows it what the person already has', () => {
    expect(extractorSystem()).toMatch(/^# Extracting the knowledge graph/);
    expect(
      extractorInput(
        [{ id: 'p-1', text: 'A symmetric matrix has real eigenvalues.' }],
        'Chose a: correct.',
        'Right.',
      ),
    ).toBe(
      "Propositions already in the learner's graph:\n- p-1: A symmetric matrix has real eigenvalues.\n\nThe span:\n\nLearner: Chose a: correct.\n\nTutor: Right.",
    );
    expect(extractorInput([], 'x', 'y')).toMatch(/\(none yet\)/);
  });

  it('reads the extractor’s JSON however it is wrapped, and nothing else', () => {
    const json =
      '{"propositions":[{"key":"p1","text":"$A^T = A$ defines a symmetric matrix."}],"chains":[],"evidence":[]}';
    expect(
      parseExtraction('```json\n' + json + '\n```')?.propositions,
    ).toHaveLength(1);
    expect(
      parseExtraction(`Here it is: ${json} Done.`)?.propositions[0].key,
    ).toBe('p1');
    expect(parseExtraction('no json here')).toBeNull();
    expect(parseExtraction('{"propositions":"nope"}')).toBeNull();
  });

  it('makes new claims, reuses the person’s own, never another person’s, and skips keys it does not know', async () => {
    const s = store();
    const model = new LearnerModel(s.prisma);
    await s.prisma.proposition.create({
      data: {
        user_id: 'me',
        text: 'Eigenvectors of distinct eigenvalues are orthogonal for a symmetric matrix.',
      },
    });
    await s.prisma.proposition.create({
      data: { user_id: 'someone-else', text: 'Not mine.' },
    });
    const written = await model.apply(
      'me',
      {
        propositions: [
          {
            key: 'p1',
            existing: 'prop-1',
            text: 'Eigenvectors of distinct eigenvalues are orthogonal.',
          },
          {
            key: 'p2',
            text: 'A real symmetric matrix has only real eigenvalues.',
          },
          {
            key: 'p3',
            existing: 'prop-2',
            text: 'A symmetric matrix is orthogonally diagonalizable.',
          },
        ],
        chains: [
          { premises: ['p1', 'p2'], conclusion: 'p3' },
          { premises: ['p9'], conclusion: 'p3' },
        ],
        evidence: [
          {
            proposition: 'p2',
            signal: 'held',
            kind: 'probe',
            note: 'Answered at once, sure.',
          },
          {
            proposition: 'p9',
            signal: 'missing',
            kind: 'answer',
            note: 'No such key.',
          },
        ],
      },
      { chatId: 'chat-1', messageId: 'reply-1' },
    );
    expect(written).toEqual({ propositions: 2, chains: 1, evidence: 1 });
    expect(
      s.props.filter((p) => p.user_id === 'me').map((p) => p.text),
    ).toEqual([
      'Eigenvectors of distinct eigenvalues are orthogonal for a symmetric matrix.',
      'A real symmetric matrix has only real eigenvalues.',
      'A symmetric matrix is orthogonally diagonalizable.',
    ]);
    expect(s.props.find((p) => p.id === 'prop-2')?.text).toBe('Not mine.');
    expect(s.chains[0]).toMatchObject({
      user_id: 'me',
      premise_ids: ['prop-1', 'prop-3'],
      conclusion_id: 'prop-4',
    });
    expect(s.evidence[0]).toMatchObject({
      proposition_id: 'prop-3',
      user_id: 'me',
      signal: 'held',
      chat_id: 'chat-1',
      message_id: 'reply-1',
    });
  });

  it('finds the person’s claims by their words, each with its state from the evidence', async () => {
    const s = store();
    const model = new LearnerModel(s.prisma);
    await model.apply(
      'me',
      {
        propositions: [
          {
            key: 'a',
            text: 'A real symmetric matrix has only real eigenvalues.',
          },
          {
            key: 'b',
            text: 'The determinant of a triangular matrix is the product of its diagonal.',
          },
        ],
        chains: [],
        evidence: [
          { proposition: 'a', signal: 'held', kind: 'probe', note: '1' },
          { proposition: 'a', signal: 'held', kind: 'answer', note: '2' },
          { proposition: 'a', signal: 'missing', kind: 'answer', note: '3' },
        ],
      },
      { chatId: null, messageId: null },
    );
    const hits = await model.search('me', 'symmetric eigenvalues');
    expect(hits.map((hit) => hit.text)).toEqual([
      'A real symmetric matrix has only real eigenvalues.',
    ]);
    // Two agreeing earlier signals against a lone latest one: shaky, as the harness's stateOf has it.
    expect(hits[0].state).toBe('shaky');
    expect(hits[0].evidence.map((e) => e.note)).toEqual(['1', '2', '3']);
    expect(await model.search('someone-else', 'symmetric')).toEqual([]);
    expect(await model.search('me', '   ')).toEqual([]);
  });

  it('gives the person their whole graph, with states, and the steps whose claims are all in it', async () => {
    const s = store();
    const model = new LearnerModel(s.prisma);
    await model.apply(
      'me',
      {
        propositions: [
          { key: 'a', text: 'Premise one.' },
          { key: 'b', text: 'Premise two.' },
          { key: 'c', text: 'The conclusion.' },
        ],
        chains: [{ premises: ['a', 'b'], conclusion: 'c' }],
        evidence: [
          {
            proposition: 'c',
            signal: 'missing',
            kind: 'answer',
            note: 'Wrong.',
          },
        ],
      },
      { chatId: null, messageId: null },
    );
    const graph = await model.graph('me');
    expect(graph.propositions).toHaveLength(3);
    expect(
      graph.propositions.find((p) => p.text === 'The conclusion.'),
    ).toMatchObject({ state: 'missing', evidence: 1 });
    expect(
      graph.propositions.find((p) => p.text === 'Premise one.'),
    ).toMatchObject({ state: 'unknown', evidence: 0 });
    expect(graph.chains).toHaveLength(1);
    expect((await model.graph('someone-else')).propositions).toEqual([]);
  });

  it('finds near-duplicates, and merges only the person’s own, moving evidence and steps to the one kept', async () => {
    const s = store();
    const model = new LearnerModel(s.prisma);
    await model.apply(
      'me',
      {
        propositions: [
          {
            key: 'a',
            text: 'A real symmetric matrix has only real eigenvalues.',
          },
          {
            key: 'b',
            text: 'Real symmetric matrices have only real eigenvalues.',
          },
          {
            key: 'c',
            text: 'A symmetric matrix is orthogonally diagonalizable.',
          },
        ],
        chains: [{ premises: ['b'], conclusion: 'c' }],
        evidence: [
          {
            proposition: 'b',
            signal: 'held',
            kind: 'answer',
            note: 'Knew it.',
          },
        ],
      },
      { chatId: null, messageId: null },
    );
    const { id: other } = await s.prisma.proposition.create({
      data: { user_id: 'other', text: 'Not mine.' },
    });
    const [a, b, c] = s.props
      .filter((p) => p.user_id === 'me')
      .map((p) => p.id);
    const pairs = await model.candidates('me');
    expect(
      pairs.some(
        (pair) => [pair.a, pair.b].sort().join() === [a, b].sort().join(),
      ),
    ).toBe(true);
    expect(auditSystem()).toMatch(/^# Auditing the graph for duplicates/);
    expect(auditInput(pairs.slice(0, 1))).toMatch(/^Pair 1:\n- prop-\d+: /);
    expect(
      parseAudit('{"merges":[{"keep":"x","drop":"y","reason":"Same claim."}]}'),
    ).toHaveLength(1);
    expect(parseAudit('nothing')).toBeNull();
    const merged = await model.merge('me', [
      {
        keep: a,
        drop: b,
        text: 'Every eigenvalue of a real symmetric matrix is real.',
      },
      { keep: a, drop: other },
      { keep: b, drop: c },
    ]);
    expect(merged).toBe(1);
    expect(s.props.map((p) => p.id)).toEqual([a, c, other]);
    expect(s.props[0].text).toBe(
      'Every eigenvalue of a real symmetric matrix is real.',
    );
    expect(s.evidence[0].proposition_id).toBe(a);
    expect(s.chains[0]).toMatchObject({ premise_ids: [a], conclusion_id: c });
    expect(await model.count('me')).toBe(2);
  });
});
