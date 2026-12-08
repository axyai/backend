/**
 * The learner's side of learning mode's pausing calls (learn-tools.ts): reading where a chat's questions and problems stand, and answering one. An answer is graded by the harness where it can be (choices, numbers, expressions and matrices by equivalence); a code answer, a proof, a sketch, or a written answer is left to the model, which reads it in the next message. Code answers are never run. When every question one reply posed is answered, the answers become the text of the learner's next message, as the harness's method expects them answered together.
 *
 * What a card may show changes with the answer: before it, the question without its key (redactAsk), the problem without its solution (redactProblem); after it, the question's key and explanation; a problem's solution only once the model concludes it.
 */
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { answerFor, type AskInput, type Problem } from '@axya/harness';
import { ZodError } from 'zod';
import { PrismaService } from '../../prisma/prisma.service';
import type { Prisma } from '../../../generated/prisma/client';
import { visibleInput } from './learn-tools';

export interface QuestionState {
  call_id: string;
  name: 'ask' | 'problem';
  message_id: string | null;
  question: Record<string, unknown>;
  answered: boolean;
  grade: string | null;
  answer: Record<string, unknown> | null;
  /** What the card may now show beyond the question: a question's key once answered, a problem's solution once concluded. */
  reveal: Record<string, unknown> | null;
}

export interface AnswerResult {
  state: QuestionState;
  /** The learner's next message, when every question of the reply is answered; null while some still wait. */
  message: string | null;
}

type Row = {
  call_id: string;
  name: string;
  message_id: string | null;
  input: unknown;
  ok: boolean;
  pauses: boolean;
  answer: unknown;
  grade: string | null;
  answered_at: Date | null;
  hints_opened: number;
  created_at: Date;
};

@Injectable()
export class LearnService {
  constructor(private readonly prisma: PrismaService) {}

  /** Every question and problem the chat's replies posed, oldest first, as their cards show them now. */
  async questions(chatId: string): Promise<QuestionState[]> {
    const rows = await this.rows(chatId);
    return rows
      .filter((row) => row.pauses && row.ok)
      .map((row) => stateOf(row, concludedAfter(rows, row)));
  }

  async answer(
    userId: string,
    chatId: string,
    callId: string,
    raw: unknown,
  ): Promise<AnswerResult> {
    const rows = await this.rows(chatId);
    const row = rows.find((entry) => entry.call_id === callId);
    if (!row || !row.pauses || !row.ok)
      throw new NotFoundException(
        'There is no question with that id in this chat.',
      );
    if (row.answered_at)
      throw new ConflictException('This question is already answered.');
    let graded: Awaited<ReturnType<typeof answerFor>>;
    try {
      graded = await answerFor(row.name, row.input, raw);
    } catch (err) {
      if (err instanceof ZodError)
        throw new BadRequestException(
          'The answer is not in the shape this question takes.',
        );
      throw err;
    }
    const hints = row.name === 'problem' ? row.hints_opened : 0;
    const answer: Record<string, unknown> = {
      ...(graded.answer as Record<string, unknown>),
      content: hints
        ? `${graded.content}\nThey opened ${hints === 1 ? 'the first hint' : `the first ${hints} hints`} before answering.`
        : graded.content,
    };
    const grade = typeof answer.grade === 'string' ? answer.grade : 'ungraded';
    const updated = await this.prisma.learnCall.updateMany({
      where: { chat_id: chatId, call_id: callId, answered_at: null },
      data: {
        answer: answer as Prisma.InputJsonObject,
        grade,
        answered_at: new Date(),
        answered_by: userId,
      },
    });
    if (updated.count === 0)
      throw new ConflictException('This question is already answered.');
    const now: Row = { ...row, answer, grade, answered_at: new Date() };
    const siblings = rows
      .filter(
        (entry) =>
          entry.pauses &&
          entry.ok &&
          entry.message_id !== null &&
          entry.message_id === row.message_id,
      )
      .map((entry) => (entry.call_id === callId ? now : entry));
    const waiting = siblings.some((entry) => !entry.answered_at);
    return {
      state: stateOf(now, false),
      message: waiting ? null : messageOf(siblings.length ? siblings : [now]),
    };
  }

  /** Opens a problem's next committed hint, one at a time, while it is unanswered; the card then shows every hint opened so far. */
  async hint(chatId: string, callId: string): Promise<QuestionState> {
    const rows = await this.rows(chatId);
    const row = rows.find((entry) => entry.call_id === callId);
    if (!row || row.name !== 'problem' || !row.ok)
      throw new NotFoundException(
        'There is no problem with that id in this chat.',
      );
    if (row.answered_at)
      throw new ConflictException('This problem is already answered.');
    const total = ((row.input as Problem | null)?.hints ?? []).length;
    if (row.hints_opened >= total)
      throw new ConflictException('Every hint is already open.');
    const opened = await this.prisma.learnCall.updateMany({
      where: {
        chat_id: chatId,
        call_id: callId,
        hints_opened: row.hints_opened,
      },
      data: { hints_opened: { increment: 1 } },
    });
    const now = {
      ...row,
      hints_opened: row.hints_opened + (opened.count ? 1 : 0),
    };
    return stateOf(now, concludedAfter(rows, row));
  }

  private rows(chatId: string): Promise<Row[]> {
    return this.prisma.learnCall.findMany({
      where: { chat_id: chatId },
      orderBy: { created_at: 'asc' },
      select: {
        call_id: true,
        name: true,
        message_id: true,
        input: true,
        ok: true,
        pauses: true,
        answer: true,
        grade: true,
        answered_at: true,
        hints_opened: true,
        created_at: true,
      },
    });
  }
}

/** Whether a problem was concluded by a later accepted conclude call. */
function concludedAfter(rows: Row[], row: Row): boolean {
  if (row.name !== 'problem') return false;
  return rows.some(
    (entry) =>
      entry.name === 'conclude' &&
      entry.ok &&
      entry.created_at > row.created_at,
  );
}

function stateOf(row: Row, concluded: boolean): QuestionState {
  const input = (row.input ?? {}) as Record<string, unknown>;
  const answered = row.answered_at !== null;
  let reveal: Record<string, unknown> | null = null;
  if (row.name === 'ask' && answered) {
    const ask = input as AskInput;
    reveal = pick({
      correct: ask.correct,
      reference: ask.reference,
      value: ask.value,
      tolerance: ask.tolerance,
      explanation: ask.explanation,
    });
  } else if (row.name === 'problem' && concluded) {
    const problem = input as Problem;
    reveal = pick({
      solution: problem.solution,
      answer: problem.answer,
      value: problem.value,
      ideas: problem.ideas,
    });
  }
  const answer = row.answer as Record<string, unknown> | null;
  return {
    call_id: row.call_id,
    name: row.name as 'ask' | 'problem',
    message_id: row.message_id,
    question: visibleInput(row.name, input, row.hints_opened),
    answered,
    grade: row.grade,
    // The text written for the model stays on the server; the card shows what the learner gave and the grade.
    answer: answer ? omit(answer, 'content') : null,
    reveal,
  };
}

/** The learner's next message: each answer as the model reads it, one per question, in the order they were posed. */
function messageOf(rows: Row[]): string {
  const parts = rows.map((row) => {
    const content = (row.answer as { content?: unknown } | null)?.content;
    return typeof content === 'string' ? content : '';
  });
  return rows.length === 1
    ? parts[0]
    : parts
        .map((part, index) => `Question ${index + 1}:\n${part}`)
        .join('\n\n');
}

const pick = (value: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined));
const omit = (value: Record<string, unknown>, key: string) =>
  Object.fromEntries(Object.entries(value).filter(([k]) => k !== key));
