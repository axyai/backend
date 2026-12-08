import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ConfigService } from '@nestjs/config';
import type { PrismaService } from '../../prisma/prisma.service';
import {
  AiChatService,
  MAX_TOOL_ROUNDS,
  type ToolKit,
} from '../ai-chat.service';
import { LearnToolkit, roleFor, visibleInput } from './learn-tools';
import { LearnService } from './learn.service';

/* Learning mode over an in-memory stand-in for the two tables it touches (chats' learn_phase and learn_calls), and one OpenAI-compatible fake model that poses a question. */

type CallRow = {
  chat_id: string;
  call_id: string;
  name: string;
  message_id: string | null;
  input: unknown;
  ok: boolean;
  pauses: boolean;
  answer: unknown;
  grade: string | null;
  answered_at: Date | null;
  answered_by: string | null;
  hints_opened: number;
  created_at: Date;
};

const CHAT = '11111111-1111-4111-8111-111111111111';
function store() {
  const chats = new Map<string, { learn_phase: string | null }>([
    [CHAT, { learn_phase: null }],
  ]);
  const calls: CallRow[] = [];
  let tick = 0;
  const matches = (row: CallRow, where: Record<string, unknown>) =>
    Object.entries(where).every(([key, value]) => {
      if (
        key === 'call_id' &&
        value &&
        typeof value === 'object' &&
        'in' in value
      )
        return (value as { in: string[] }).in.includes(row.call_id);
      return (row as unknown as Record<string, unknown>)[key] === value;
    });
  const prisma = {
    chat: {
      findUnique: ({ where }: { where: { id: string } }) =>
        Promise.resolve(chats.get(where.id) ?? null),
      update: ({
        where,
        data,
      }: {
        where: { id: string };
        data: { learn_phase: string };
      }) => {
        chats.set(where.id, { ...chats.get(where.id)!, ...data });
        return Promise.resolve({});
      },
    },
    learnCall: {
      findMany: ({ where }: { where: Record<string, unknown> }) =>
        Promise.resolve(
          calls
            .filter((row) => matches(row, where))
            // Copies, as Prisma returns: a later update never changes what was read.
            .map((row) => ({ ...row }))
            .sort((a, b) => a.created_at.getTime() - b.created_at.getTime()),
        ),
      upsert: ({
        where,
        create,
        update,
      }: {
        where: { chat_id_call_id: { chat_id: string; call_id: string } };
        create: Partial<CallRow>;
        update: Partial<CallRow>;
      }) => {
        const found = calls.find(
          (row) =>
            row.chat_id === where.chat_id_call_id.chat_id &&
            row.call_id === where.chat_id_call_id.call_id,
        );
        if (found) Object.assign(found, update);
        else
          calls.push({
            ...{
              message_id: null,
              answer: null,
              grade: null,
              answered_at: null,
              answered_by: null,
              hints_opened: 0,
              pauses: false,
              created_at: new Date(1_000 + tick++),
            },
            ...create,
          } as CallRow);
        return Promise.resolve({});
      },
      updateMany: ({
        where,
        data,
      }: {
        where: Record<string, unknown>;
        data: Partial<CallRow>;
      }) => {
        const hit = calls.filter((row) => matches(row, where));
        hit.forEach((row) => {
          for (const [key, value] of Object.entries(data)) {
            const field = row as unknown as Record<string, unknown>;
            field[key] =
              value && typeof value === 'object' && 'increment' in value
                ? (field[key] as number) +
                  (value as { increment: number }).increment
                : value;
          }
        });
        return Promise.resolve({ count: hit.length });
      },
    },
  };
  return { prisma: prisma as unknown as PrismaService, chats, calls };
}

const question = {
  purpose: 'check',
  kind: 'choice',
  prompt: 'Which matrix is symmetric?',
  options: [
    { id: 'a', text: '$\\begin{pmatrix}1&2\\\\2&1\\end{pmatrix}$' },
    { id: 'b', text: '$\\begin{pmatrix}1&2\\\\3&1\\end{pmatrix}$' },
  ],
  correct: ['a'],
  explanation: 'It equals its transpose.',
};

describe('learning mode’s method tools', () => {
  it('gives each phase its role, and each role its tools with their schemas', () => {
    expect([
      roleFor(null),
      roleFor('probe'),
      roleFor('teach'),
      roleFor('practice'),
    ]).toEqual(['prober', 'prober', 'teacher', 'practitioner']);
    const { prisma } = store();
    const prober = new LearnToolkit(prisma, CHAT, 'prober');
    expect(prober.tools.map((tool) => tool.name)).toEqual([
      'ask',
      'assessment',
      'graph_search',
    ]);
    expect(prober.tools[0].inputSchema).toMatchObject({
      type: 'object',
      properties: { prompt: {}, kind: {} },
    });
    expect(
      new LearnToolkit(prisma, CHAT, 'practitioner').tools.map((t) => t.name),
    ).toEqual(['problem', 'conclude', 'ask', 'graph_search']);
    expect(prober.prompt.length).toBeGreaterThan(1_000);
  });

  it('keeps a question’s key on the server, shows the rest, and pauses the turn', async () => {
    const { prisma, calls } = store();
    const run = await new LearnToolkit(prisma, CHAT, 'prober').run(
      'q1',
      'ask',
      question,
    );
    expect(run).toMatchObject({ ok: true, pause: true });
    expect(run.visible).not.toHaveProperty('correct');
    expect(run.visible).not.toHaveProperty('explanation');
    expect(run.visible).toMatchObject({
      prompt: question.prompt,
      options: question.options,
    });
    expect(calls[0]).toMatchObject({
      call_id: 'q1',
      name: 'ask',
      ok: true,
      pauses: true,
      input: { correct: ['a'] },
    });
  });

  it('refuses a call the tool cannot use, and does not pause', async () => {
    const { prisma, calls } = store();
    const run = await new LearnToolkit(prisma, CHAT, 'prober').run(
      'q1',
      'ask',
      { ...question, options: undefined },
    );
    expect(run).toMatchObject({ ok: false, pause: false });
    expect(calls[0]).toMatchObject({ ok: false, pauses: false });
  });

  it('moves the chat from measuring to teaching when the assessment is recorded', async () => {
    const { prisma, chats } = store();
    const run = await new LearnToolkit(prisma, CHAT, 'prober').run(
      'a1',
      'assessment',
      {
        goal: 'Diagonalize a symmetric matrix.',
        strands: [
          {
            topic: 'Eigenvalues',
            holds: 'Computes them for 2×2.',
            stops: 'Has not met the spectral theorem.',
            unknown: '',
          },
        ],
        start: 'The spectral theorem for 2×2 symmetric matrices.',
      },
    );
    expect(run.ok).toBe(true);
    expect(chats.get(CHAT)?.learn_phase).toBe('teach');
  });
});

describe('answering a question', () => {
  const posed = async (ids: string[]) => {
    const s = store();
    const kit = new LearnToolkit(s.prisma, CHAT, 'prober');
    for (const id of ids) await kit.run(id, 'ask', question);
    await kit.attach('reply-1', ids);
    return { ...s, service: new LearnService(s.prisma) };
  };

  it('grades it, shows the key after, and makes it the next message', async () => {
    const { service } = await posed(['q1']);
    const result = await service.answer('user-1', CHAT, 'q1', {
      choice: ['a'],
      confidence: 80,
    });
    expect(result.state).toMatchObject({
      answered: true,
      grade: 'correct',
      reveal: { correct: ['a'], explanation: 'It equals its transpose.' },
    });
    expect(result.state.answer).not.toHaveProperty('content');
    expect(result.message).toMatch(/correct/i);
    const [state] = await service.questions(CHAT);
    expect(state).toMatchObject({
      call_id: 'q1',
      answered: true,
      message_id: 'reply-1',
    });
  });

  it('refuses a second answer, an unknown question, and an answer of the wrong shape', async () => {
    const { service } = await posed(['q1']);
    await expect(
      service.answer('u', CHAT, 'nope', { choice: ['a'] }),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      service.answer('u', CHAT, 'q1', { confidence: 'very' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await service.answer('u', CHAT, 'q1', { choice: ['b'] });
    await expect(
      service.answer('u', CHAT, 'q1', { choice: ['a'] }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('sends several questions of one reply together, once the last is answered', async () => {
    const { service } = await posed(['q1', 'q2']);
    const first = await service.answer('u', CHAT, 'q1', { choice: ['a'] });
    expect(first.message).toBeNull();
    const second = await service.answer('u', CHAT, 'q2', { unsure: true });
    expect(second.message).toMatch(/^Question 1:\n[\s\S]*\n\nQuestion 2:\n/);
  });

  it('shows a problem’s solution only once it is concluded', async () => {
    const s = store();
    const kit = new LearnToolkit(s.prisma, CHAT, 'practitioner');
    const problem = {
      statement: 'Show that $A^TA$ is symmetric.',
      kind: 'text',
      solution: '$(A^TA)^T = A^TA$.',
      hints: ['Transpose it.'],
    };
    expect((await kit.run('p1', 'problem', problem)).visible).toEqual({
      statement: problem.statement,
      kind: 'text',
      hints: [],
      hintCount: 1,
    });
    await kit.attach('reply-1', ['p1']);
    const service = new LearnService(s.prisma);
    expect((await service.questions(CHAT))[0].reveal).toBeNull();
    expect(
      (
        await kit.run('c1', 'conclude', {
          outcome: 'solved',
          note: 'Saw it at once.',
        })
      ).ok,
    ).toBe(true);
    expect((await service.questions(CHAT))[0].reveal).toEqual({
      solution: problem.solution,
    });
    expect(visibleInput('plan', { goal: 'x' })).toEqual({ goal: 'x' });
  });
});

describe('a pausing call in the model’s loop', () => {
  const bodies: Array<{ messages: Array<{ role: string }> }> = [];
  const server: Server = createServer((req: IncomingMessage, res) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => (raw += chunk.toString()));
    req.on('end', () => {
      bodies.push(JSON.parse(raw) as (typeof bodies)[number]);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const chunk = (
        delta: Record<string, unknown>,
        finish: string | null = null,
      ) =>
        res.write(
          `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: 'f', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`,
        );
      chunk({ content: 'First, a quick check.' });
      chunk({
        tool_calls: [
          {
            index: 0,
            id: 'q1',
            type: 'function',
            function: { name: 'ask', arguments: JSON.stringify(question) },
          },
        ],
      });
      chunk({}, 'tool_calls');
      res.end('data: [DONE]\n\n');
    });
  });
  let url = '';
  beforeAll(
    () =>
      new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', () => {
          url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
          resolve();
        }),
      ),
  );
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it('ends the reply after the question, without calling the model again', async () => {
    const { prisma } = store();
    const learn = new LearnToolkit(prisma, CHAT, 'prober');
    const kit: ToolKit = {
      tools: learn.tools.map((tool) => ({
        ...tool,
        server: 'learn',
        remoteName: tool.name,
      })),
      maxRounds: MAX_TOOL_ROUNDS,
      run: async ({ id, name, args }) => {
        const ran = await learn.run(id, name, args);
        return { text: ran.text, isError: !ran.ok, pause: ran.pause };
      },
    };
    const service = new AiChatService(
      { get: () => undefined } as unknown as ConfigService,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    let text = '';
    await service.streamModel(
      {
        source: 'own',
        provider: 'compatible',
        model: 'f',
        modelName: 'F',
        credentials: {
          provider: 'compatible',
          key: 'k',
          baseUrl: url,
          guarded: false,
          local: false,
        },
        contextTokens: null,
        maxOutputTokens: 300,
        temperature: null,
        systemNote: null,
        tools: true,
      },
      {
        system: 'Teach.',
        messages: [{ role: 'user', content: 'Teach me symmetric matrices.' }],
      },
      (d) => (text += d),
      new AbortController().signal,
      { requests: 0, inputTokens: 0, outputTokens: 0 },
      kit,
    );
    expect(text).toBe('First, a quick check.');
    expect(bodies).toHaveLength(1);
  });
});

describe('a problem’s hints', () => {
  it('opens them one at a time, shows only those, and tells the tutor how many were opened', async () => {
    const s = store();
    const kit = new LearnToolkit(s.prisma, CHAT, 'practitioner');
    await kit.run('p1', 'problem', {
      statement: 'Find $\\det A$.',
      kind: 'number',
      value: 6,
      solution: 'Expand along the first row.',
      hints: ['Look at the first row.', 'Two of its entries are zero.'],
    });
    await kit.attach('reply-1', ['p1']);
    const service = new LearnService(s.prisma);
    expect((await service.questions(CHAT))[0].question).toMatchObject({
      hints: [],
      hintCount: 2,
    });
    expect((await service.hint(CHAT, 'p1')).question).toMatchObject({
      hints: ['Look at the first row.'],
      hintCount: 2,
    });
    expect((await service.hint(CHAT, 'p1')).question).toMatchObject({
      hints: ['Look at the first row.', 'Two of its entries are zero.'],
    });
    await expect(service.hint(CHAT, 'p1')).rejects.toBeInstanceOf(
      ConflictException,
    );
    await expect(service.hint(CHAT, 'nope')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    const result = await service.answer('u', CHAT, 'p1', { response: '6' });
    expect(result.state.grade).toBe('correct');
    expect(result.message).toMatch(
      /They opened the first 2 hints before answering\.$/,
    );
    await expect(service.hint(CHAT, 'p1')).rejects.toBeInstanceOf(
      ConflictException,
    );
  });
});

describe('a construction answered on the sheet', () => {
  it('reaches the tutor as named steps, the given points first', async () => {
    const s = store();
    const kit = new LearnToolkit(s.prisma, CHAT, 'teacher');
    const run = await kit.run('c1', 'ask', {
      purpose: 'check',
      kind: 'construction',
      prompt: 'Construct the perpendicular bisector of $AB$.',
      given: [
        { x: 200, y: 180 },
        { x: 400, y: 180 },
      ],
      reference:
        'Two circles of radius AB about A and B; the line through their meets.',
    });
    expect(run.ok).toBe(true);
    await kit.attach('reply-1', ['c1']);
    const objects = [
      { id: 'given-0', kind: 'point', x: 200, y: 180 },
      { id: 'given-1', kind: 'point', x: 400, y: 180 },
      { id: 'c1', kind: 'circle', center: 'given-0', through: 'given-1' },
      { id: 'c2', kind: 'circle', center: 'given-1', through: 'given-0' },
      { id: 'm1', kind: 'meet', of: ['c1', 'c2'], which: 0 },
      { id: 'm2', kind: 'meet', of: ['c1', 'c2'], which: 1 },
      { id: 'l1', kind: 'line', a: 'm1', b: 'm2', extent: 'line' },
    ];
    const result = await new LearnService(s.prisma).answer('u', CHAT, 'c1', {
      response: JSON.stringify(objects),
    });
    expect(result.state.grade).toBe('ungraded');
    expect(result.message).toMatch(
      /1\. A is a given point at \(200, 180\)\.\n2\. B is a given point/,
    );
    expect(result.message).toMatch(/Draw the line CD\./);
  });
});
