/**
 * Learning paths (harness/PLAN.md, step 5): a goal too large for one session ("the material for my thermodynamics exam") planned as the sessions that reach it, each a step that rests on the ones before. The planner is the harness's paths prompt on the person's own model, shown what their knowledge graph already holds so the path leaves it out; its answer must be a path (`pathOutput`) whose steps are a graph without cycles (`pathProblem`), and is asked again once with the problem named when it is not.
 *
 * A path becomes a project: its title, the goal as its description (none when the goal is the title), and one chat per step, each a learning chat (a practice step already in practice), with the path kept on the project (`projects.path`) so the project page can draw it and open a step with its first message. A project's sharing then lets a class or a study group take a path together.
 */
import {
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  composeFolder,
  jsonFrom,
  pathOutput,
  pathProblem,
  type PathOutput,
} from '@axya/harness';
import { fileSource } from '@axya/harness/node';
import { PrismaService } from '../../prisma/prisma.service';
import { AiChatService, type Meter } from '../ai-chat.service';
import { AiUsageService } from '../ai-usage.service';
import { LearnerModel } from './learner-model';
import type { Prisma } from '../../../generated/prisma/client';

export interface PathStep {
  id: string;
  title: string;
  kind: 'teach' | 'practice';
  prompt: string;
  why: string;
  after: string[];
  chat_id: string;
}

export interface StoredPath {
  v: 1;
  goal: string;
  title: string;
  steps: PathStep[];
}

const PLAN_TIMEOUT_MS = 120_000;
const KNOWN_FOR_PLANNING = 120;

let pathsPrompt: string | null = null;
const pathsSystem = () =>
  (pathsPrompt ??= composeFolder(fileSource(), 'paths', () => false));

/** The planner's message: the goal, then what the learner already holds. */
export function plannerInput(goal: string, held: string[]): string {
  const holds = held.length
    ? held.map((text) => `- ${text}`).join('\n')
    : '(nothing recorded yet)';
  return `The goal: ${goal.trim()}\n\nWhat the learner already holds, from their knowledge graph:\n${holds}`;
}

/** The planner's reply as a path, or why it is not one. */
export function readPath(reply: string): PathOutput | string {
  let raw: unknown;
  try {
    raw = jsonFrom(reply);
  } catch {
    return 'The answer was not a JSON object.';
  }
  const parsed = pathOutput.safeParse(raw);
  if (!parsed.success)
    return `The path does not have the required shape: ${parsed.error.issues
      .slice(0, 3)
      .map((issue) => `${issue.path.join('.') || 'path'}: ${issue.message}`)
      .join('; ')}.`;
  return pathProblem(parsed.data) ?? parsed.data;
}

@Injectable()
export class PathsService {
  private readonly logger = new Logger(PathsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly chat: AiChatService,
    private readonly usage: AiUsageService,
  ) {}

  /** Plans a path to the goal on the person's chosen model and makes it a project with a learning chat per step. */
  async plan(
    userId: string,
    goal: string,
    requested: { provider?: string | null; model?: string | null } = {},
  ): Promise<{ project_id: string; path: StoredPath }> {
    const route = await this.chat.route(userId, requested);
    if (route.source === 'local')
      throw new BadRequestException({
        message:
          'Planning a path needs a model: add an API key in AI settings.',
        code: 'no_model',
      });
    const held = (
      await new LearnerModel(this.prisma).known(userId, KNOWN_FOR_PLANNING)
    ).map((entry) => entry.text);
    const meter: Meter = { requests: 0, inputTokens: 0, outputTokens: 0 };
    const started = Date.now();
    // deleted: the planner's own prompt turns, not a read of stored messages.
    const messages: { role: 'user' | 'assistant'; content: string }[] = [
      { role: 'user', content: plannerInput(goal, held) },
    ];
    let path: PathOutput | string = 'Not asked yet.';
    try {
      // One more try with the problem named, as the tutor's planner does.
      for (let attempt = 0; attempt < 2; attempt++) {
        let out = '';
        await this.chat.streamModel(
          { ...route, maxOutputTokens: Math.max(route.maxOutputTokens, 4_096) },
          { system: pathsSystem(), messages },
          (delta) => (out += delta),
          AbortSignal.timeout(PLAN_TIMEOUT_MS),
          meter,
        );
        path = readPath(out);
        if (typeof path !== 'string') break;
        messages.push(
          { role: 'assistant', content: out },
          {
            role: 'user',
            content: `That is not a usable path: ${path} Return the corrected JSON object only.`,
          },
        );
      }
    } finally {
      if (meter.requests > 0)
        await this.usage
          .record({
            userId,
            provider: route.provider,
            model: route.model,
            requests: meter.requests,
            inputTokens: meter.inputTokens,
            outputTokens: meter.outputTokens,
            durationMs: Date.now() - started,
            ok: typeof path !== 'string',
            keySource: route.source,
          })
          .catch(() => undefined);
    }
    if (typeof path === 'string') {
      this.logger.warn(`The planner gave no usable path: ${path}`);
      throw new ServiceUnavailableException({
        message:
          'The model did not plan a usable path. Try again, or choose another model.',
        code: 'no_path',
      });
    }
    return this.make(userId, goal, path, route.model);
  }

  /** The project and its step chats, in one transaction. */
  private async make(
    userId: string,
    goal: string,
    path: PathOutput,
    model: string,
  ): Promise<{ project_id: string; path: StoredPath }> {
    return this.prisma.$transaction(async (tx) => {
      const project = await tx.project.create({
        data: {
          title: path.title.slice(0, 200),
          // A goal that only repeats the title would show twice on the page.
          description:
            goal.trim().toLowerCase() === path.title.trim().toLowerCase()
              ? ''
              : goal.trim().slice(0, 2_000),
          created_by: userId,
        },
        select: { id: true },
      });
      const steps: PathStep[] = [];
      for (const step of path.steps) {
        const chat = await tx.chat.create({
          data: {
            title: step.title.slice(0, 200),
            project_id: project.id,
            created_by: userId,
            model_id: model.slice(0, 100),
            model_version: '1.0',
            learn: true,
            learn_phase: step.kind === 'practice' ? 'practice' : null,
            last_active_at: new Date(),
          },
          select: { id: true },
        });
        await tx.chatParticipant.create({
          data: { chat_id: chat.id, user_id: userId },
        });
        steps.push({
          id: step.id,
          title: step.title,
          kind: step.kind,
          prompt: step.prompt,
          why: step.why ?? '',
          after: step.after ?? [],
          chat_id: chat.id,
        });
      }
      const stored: StoredPath = {
        v: 1,
        goal: goal.trim(),
        title: path.title,
        steps,
      };
      // trash: the project was made a moment ago in this transaction, so it is in use.
      await tx.project.update({
        where: { id: project.id },
        data: { path: stored as unknown as Prisma.InputJsonObject },
      });
      return { project_id: project.id, path: stored };
    });
  }
}
