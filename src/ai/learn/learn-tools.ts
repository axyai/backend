/**
 * Learning mode's method tools, from @axya/harness, on Axya's Postgres: the role a learning chat speaks in (by its phase), that role's prompt and tools, and the ports the tools read and change (the chat's phase, and the method calls kept in `learn_calls`). A call's full input (a question's key, a problem's committed solution) is kept in `learn_calls`; what the browser and the stored reply see is the redacted form. A call to `ask` or `problem` pauses the turn: the learner answers on the card, and the answer is graded (learn.controller.ts) and sent as their next message.
 */
import {
  PAUSE_NOTICE,
  composePrompt,
  redactAsk,
  redactProblem,
  runTool,
  toolsFor,
  type AskInput,
  type HarnessPorts,
  type Message,
  type Phase,
  type Problem,
  type Role,
  type ToolSpec,
} from '@axya/harness';
import { fileSource } from '@axya/harness/node';
import { z } from 'zod';
import type { PrismaService } from '../../prisma/prisma.service';
import { LearnerModel } from './learner-model';
import type { Prisma } from '../../../generated/prisma/client';

/** The role a learning chat answers in, from its phase. */
export function roleFor(phase: string | null | undefined): Role {
  if (phase === 'teach') return 'teacher';
  if (phase === 'practice') return 'practitioner';
  return 'prober';
}

/** The role's prompt, the harness's method for it, read once per role. */
const prompts = new Map<Role, string>();
export function rolePrompt(role: Role): string {
  let prompt = prompts.get(role);
  if (prompt === undefined) {
    prompt = composePrompt(fileSource(), role);
    prompts.set(role, prompt);
  }
  return prompt;
}

/** The tools' names for the reader. */
const TITLES: Record<string, string> = {
  ask: 'Ask a question',
  assessment: 'Record what you hold',
  plan: 'Set the plan',
  problem: 'Pose a problem',
  conclude: 'Conclude the problem',
  graph_search: 'Search what you have learned',
};
export const LEARN_SOURCE = 'Learning mode';
export const learnTitle = (name: string) => TITLES[name] ?? name;
export const PAUSING = new Set(['ask', 'problem']);

/** What the learner may see of a call's input: a question without its key, a problem without its solution and with only the hints opened so far. */
export function visibleInput(
  name: string,
  input: unknown,
  hintsOpened = 0,
): Record<string, unknown> {
  const value = (input ?? {}) as Record<string, unknown>;
  if (name === 'ask') return redactAsk(value as AskInput);
  if (name === 'problem') return redactProblem(value as Problem, hintsOpened);
  return value;
}

/** The harness's ports over a chat: its phase on the chat, its method calls rebuilt as the harness's message record (enough for the plan's state and the open problem), and the learner's own knowledge graph for graph_search (learner-model.ts). */
export function learnPorts(
  prisma: PrismaService,
  chatId: string,
  userId: string | null = null,
): HarnessPorts {
  return {
    sessions: {
      phase: async () => {
        // trash: read during an answer, after the route's assertChatAccess, which refuses a trashed chat.
        const chat = await prisma.chat.findUnique({
          where: { id: chatId },
          select: { learn_phase: true },
        });
        if (!chat) return null;
        return (chat.learn_phase as Phase | null) ?? 'probe';
      },
      setPhase: async (_session, phase) => {
        // trash: written during an answer, after the route's assertChatAccess, which refuses a trashed chat.
        await prisma.chat.update({
          where: { id: chatId },
          data: { learn_phase: phase },
        });
      },
      messages: async () => recordOf(await callsOf(prisma, chatId)),
    },
    // The learner's own knowledge graph (learner-model.ts); none without a person.
    graph: {
      search: (query) =>
        userId ? new LearnerModel(prisma).search(userId, query) : [],
    },
  };
}

type CallRow = {
  call_id: string;
  name: string;
  input: unknown;
  ok: boolean;
  answer: unknown;
  created_at: Date;
};

function callsOf(prisma: PrismaService, chatId: string): Promise<CallRow[]> {
  return prisma.learnCall.findMany({
    where: { chat_id: chatId },
    orderBy: { created_at: 'asc' },
    select: {
      call_id: true,
      name: true,
      input: true,
      ok: true,
      answer: true,
      created_at: true,
    },
  });
}

/** The calls as the harness's message record: each a tutor turn with its call and its result, and an answered call's answer after it. */
function recordOf(rows: CallRow[]): Message[] {
  const out: Message[] = [];
  rows.forEach((row, index) => {
    const at = row.created_at.toISOString();
    out.push({
      id: `call-${row.call_id}`,
      sessionId: 'chat',
      turnId: row.call_id,
      seq: index * 2,
      role: 'tutor',
      createdAt: at,
      parts: [
        {
          type: 'tool-call',
          id: row.call_id,
          name: row.name,
          input: row.input,
        },
        {
          type: 'tool-result',
          id: row.call_id,
          name: row.name,
          content: row.ok ? 'ok' : 'refused',
          isError: !row.ok,
        },
      ],
    } as unknown as Message);
    if (row.answer)
      out.push({
        id: `answer-${row.call_id}`,
        sessionId: 'chat',
        turnId: row.call_id,
        seq: index * 2 + 1,
        role: 'learner',
        createdAt: at,
        parts: [
          {
            type: 'answer',
            id: row.call_id,
            name: row.name,
            answer: row.answer,
            content: '',
          },
        ],
      } as unknown as Message);
  });
  return out;
}

export interface LearnTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface LearnRun {
  ok: boolean;
  /** What the model reads back. */
  text: string;
  /** The call posed something to the learner: the turn ends after this batch. */
  pause: boolean;
  /** What the learner may see of the input. */
  visible: Record<string, unknown>;
}

/** The tools of a learning chat's role, as the chat's model sees them, and how a call is run and kept. */
export class LearnToolkit {
  private readonly specs: Map<string, ToolSpec>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly chatId: string,
    readonly role: Role,
    /** Whose knowledge graph graph_search reads: the person the chat is answering. */
    userId: string | null = null,
  ) {
    this.specs = new Map(
      toolsFor(role, learnPorts(prisma, chatId, userId)).map((spec) => [
        spec.name,
        spec,
      ]),
    );
  }

  get tools(): LearnTool[] {
    return [...this.specs.values()].map((spec) => ({
      name: spec.name,
      description: spec.description,
      inputSchema: z.toJSONSchema(spec.input, { io: 'input' }),
    }));
  }

  has(name: string): boolean {
    return this.specs.has(name);
  }

  get prompt(): string {
    return rolePrompt(this.role);
  }

  /** Runs one call, keeps it with its full input, and says whether it paused the turn. */
  async run(
    callId: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<LearnRun> {
    const spec = this.specs.get(name)!;
    const outcome = await runTool(spec, args, {
      sessionId: this.chatId,
      turnId: callId,
      role: this.role,
    });
    const pause = outcome.ok && spec.pauses === true;
    await this.prisma.learnCall.upsert({
      where: { chat_id_call_id: { chat_id: this.chatId, call_id: callId } },
      create: {
        chat_id: this.chatId,
        call_id: callId,
        name,
        input: args as Prisma.InputJsonObject,
        ok: outcome.ok,
        pauses: pause,
      },
      update: {
        name,
        input: args as Prisma.InputJsonObject,
        ok: outcome.ok,
        pauses: pause,
      },
    });
    return {
      ok: outcome.ok,
      text: outcome.ok
        ? pause
          ? PAUSE_NOTICE
          : outcome.content
        : outcome.error,
      pause,
      visible: visibleInput(name, args),
    };
  }

  /** Ties the calls this turn made to the reply that made them, once it is stored. */
  async attach(messageId: string, callIds: string[]): Promise<void> {
    if (!callIds.length) return;
    await this.prisma.learnCall.updateMany({
      where: {
        chat_id: this.chatId,
        call_id: { in: callIds },
        message_id: null,
      },
      data: { message_id: messageId },
    });
  }
}
