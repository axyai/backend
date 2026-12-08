import { ServiceUnavailableException } from '@nestjs/common';
import type { PrismaService } from '../../prisma/prisma.service';
import type {
  AiChatService,
  ChatRoute,
  Meter,
  Prompt,
} from '../ai-chat.service';
import type { AiUsageService } from '../ai-usage.service';
import { PathsService, plannerInput, readPath } from './paths.service';

/* Planning a path with a fake model and an in-memory stand-in for the rows it makes. */

const good = {
  title: 'Linear algebra to the spectral theorem',
  steps: [
    {
      id: 'systems',
      title: 'Linear systems',
      kind: 'teach',
      prompt: 'Teach me to solve linear systems.',
      why: 'You need it for everything after.',
      after: [],
    },
    {
      id: 'eigen',
      title: 'Eigenvalues',
      kind: 'teach',
      prompt: 'Teach me eigenvalues.',
      why: 'The theorem is about them.',
      after: ['systems'],
    },
    {
      id: 'drill',
      title: 'Practice eigenvalues',
      kind: 'practice',
      prompt: 'Give me eigenvalue problems.',
      why: '',
      after: ['eigen'],
    },
  ],
};
const cyclic = {
  ...good,
  steps: good.steps.map((step) =>
    step.id === 'systems' ? { ...step, after: ['drill'] } : step,
  ),
};

function setup(replies: string[]) {
  const projects: Array<Record<string, unknown>> = [];
  const chats: Array<Record<string, unknown>> = [];
  const participants: Array<Record<string, unknown>> = [];
  let n = 0;
  const prisma = {
    proposition: {
      findMany: () =>
        Promise.resolve([
          { id: 'p', text: 'Gaussian elimination solves a linear system.' },
        ]),
    },
    project: {
      create: ({ data }: { data: Record<string, unknown> }) => {
        projects.push({ id: `project-${++n}`, ...data });
        return Promise.resolve({ id: `project-${n}` });
      },
      update: ({
        where,
        data,
      }: {
        where: { id: string };
        data: Record<string, unknown>;
      }) => {
        Object.assign(
          projects.find((p) => p.id === where.id)!,
          data,
        );
        return Promise.resolve({});
      },
    },
    chat: {
      create: ({ data }: { data: Record<string, unknown> }) => {
        chats.push({ id: `chat-${++n}`, ...data });
        return Promise.resolve({ id: `chat-${n}` });
      },
    },
    chatParticipant: {
      create: ({ data }: { data: Record<string, unknown> }) => {
        participants.push(data);
        return Promise.resolve({});
      },
    },
    $transaction: <T>(work: (tx: unknown) => Promise<T>) => work(prisma),
  };
  const prompts: Prompt[] = [];
  const route = {
    source: 'own',
    provider: 'anthropic',
    model: 'claude-fake',
    maxOutputTokens: 1_000,
  } as ChatRoute;
  const chat = {
    route: () => Promise.resolve(route),
    streamModel: (
      _route: ChatRoute,
      prompt: Prompt,
      onText: (d: string) => void,
      _signal: AbortSignal,
      meter: Meter,
    ) => {
      prompts.push(JSON.parse(JSON.stringify(prompt)) as Prompt);
      meter.requests += 1;
      onText(replies.shift() ?? '');
      return Promise.resolve();
    },
  } as unknown as AiChatService;
  const recorded: unknown[] = [];
  const usage = {
    record: (entry: unknown) => (recorded.push(entry), Promise.resolve()),
  } as unknown as AiUsageService;
  return {
    service: new PathsService(prisma as unknown as PrismaService, chat, usage),
    projects,
    chats,
    participants,
    prompts,
    recorded,
  };
}

describe('planning a learning path', () => {
  it('reads a path from the planner’s reply, and says what is wrong with one that is not', () => {
    expect(
      readPath('```json\n' + JSON.stringify(good) + '\n```'),
    ).toMatchObject({ title: good.title });
    expect(readPath('no json')).toBe('The answer was not a JSON object.');
    expect(readPath('{"title":"x","steps":[]}')).toMatch(
      /^The path does not have the required shape/,
    );
    expect(typeof readPath(JSON.stringify(cyclic))).toBe('string');
    expect(plannerInput(' Thermodynamics ', [])).toBe(
      'The goal: Thermodynamics\n\nWhat the learner already holds, from their knowledge graph:\n(nothing recorded yet)',
    );
  });

  it('makes the path a project with a learning chat per step, a practice step already in practice', async () => {
    const s = setup([`Here: ${JSON.stringify(good)}`]);
    const made = await s.service.plan('me', 'The spectral theorem', {});
    expect(s.prompts[0].messages[0].content).toMatch(
      /Gaussian elimination solves a linear system\./,
    );
    expect(s.projects[0]).toMatchObject({
      title: good.title,
      description: 'The spectral theorem',
      created_by: 'me',
    });
    expect(
      s.chats.map((c) => [c.title, c.learn, c.learn_phase, c.project_id]),
    ).toEqual([
      ['Linear systems', true, null, 'project-1'],
      ['Eigenvalues', true, null, 'project-1'],
      ['Practice eigenvalues', true, 'practice', 'project-1'],
    ]);
    expect(s.participants).toHaveLength(3);
    expect(
      made.path.steps.map((step) => [step.id, step.chat_id, step.after]),
    ).toEqual([
      ['systems', 'chat-2', []],
      ['eigen', 'chat-3', ['systems']],
      ['drill', 'chat-4', ['eigen']],
    ]);
    expect((s.projects[0].path as { steps: unknown[] }).steps).toHaveLength(3);
    expect(s.recorded).toHaveLength(1);
  });

  it('asks once more with the problem named, and makes nothing when the second answer is no better', async () => {
    const fixed = setup([JSON.stringify(cyclic), JSON.stringify(good)]);
    await fixed.service.plan('me', 'Goal', {});
    expect(fixed.prompts[1].messages.at(-1)?.content).toMatch(
      /^That is not a usable path: /,
    );
    expect(fixed.chats).toHaveLength(3);
    const broken = setup(['nope', 'still nope']);
    await expect(broken.service.plan('me', 'Goal', {})).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(broken.projects).toHaveLength(0);
    expect(broken.recorded).toHaveLength(1);
  });
});
