/**
 * Deep research: a question, a plan the person approves, a bounded run, and a cited report, as one assistant message (research-format.ts).
 *
 * 1. Propose (one model call, not counted against the month): the question is stored, and the model splits it into sub-questions, each naming where to look (the scholarly indexes, the web, the chat's PDFs, the person's library). The plan is stored as the reply with every ceiling of the person's plan (research-limits.ts), and nothing more happens until the person who asked approves it, edits it, or cancels it.
 * 2. Approve: the monthly messages the run can count are taken (one per sub-question, planned or follow-up, the unused given back at the end), and the run starts on the server, apart from any page: a page can close, reload, or reattach, and everyone in the chat sees it through the live connection (`message.updated` with the stored message at each step, `research.text` while the report is written).
 * 3. Run: each sub-question in turn is searched where the plan says, the best few results are read (pages through the page reader with robots and politeness, papers by their abstracts and, for one open paper per step, its PDF), and one model call takes notes from them, citing them by label and naming gaps. Where the notes show a gap, follow-up sub-questions are added, within the ceiling on rounds and follow-ups. Sources, model calls, and wall time each have a ceiling, stated before approval; reaching one moves straight on to the report.
 * 4. Report: one model call writes the report from the notes, every claim cited [Source n], ending with what remains uncertain. What was read and what was skipped (and why) are kept in the block, not left to the model.
 *
 * Stop keeps what was found: "Write the report now" ends the searching and writes the report from the notes so far; "Stop" ends everything at once and keeps the findings so far (and any of the report already written) without another model call. A failure part way is kept the same way, with the reason. A run lives in this server's memory: if the server restarts, the run does not continue; at start-up, and whenever a page asks about a run no server has written for two minutes, it is marked interrupted, its findings so far are kept, and the messages it did not use are given back.
 */
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../prisma/prisma.service';
import {
  AiChatService,
  ChatFailure,
  type ChatRoute,
  type Meter,
  type Prompt,
} from '../ai-chat.service';
import { AiUsageService } from '../ai-usage.service';
import { LOCAL_PROVIDER, PROVIDERS } from '../ai-providers';
import { UserRateLimit } from '../ai-limits';
import { citedRows } from '../sources';
import type { OfferedSource } from '../retrieval';
import { LiveEvents } from '../../yjs/live-events.service';
import { NotificationTriggers } from '../../notifications/notification-triggers.service';
import { REPLY_TEXT_EVERY_MS } from '../../yjs/live-limits';
import { PapersService } from '../../modules/papers/papers.service';
import { LibraryService } from '../../modules/library/library.service';
import { dayAndMonth } from '../../common/plan-limits';
import { LIVE_MESSAGE } from '../../common/access/trash';
import {
  PlanLimitException,
  type UsageTicket,
} from '../../common/plan-limits.service';
import { WebSearchService } from '../web/web-search.service';
import { PageReader } from '../web/page-reader';
import { WebSearchError } from '../web/web-search.types';
import { OWN_KEY_WEB_SEARCHES_PER_DAY } from '../../common/plan-limits.service';
import { bestPassage, queryOf, siteOf } from '../web/passages';
import { screenText } from '../web/untrusted';
import {
  cleanAbstract,
  httpsAddress,
  paperFields,
} from '../web/grounding.service';
import { snippetFor } from '../web/grounding-format';
import {
  ENDED,
  checkPlanEdit,
  keptMarkdown,
  nothingReadNote,
  planMarkdown,
  readResearch,
  researchText,
  uncertainOf,
  withResearch,
  type ResearchPhase,
  type ResearchRecord,
  type ResearchSource,
  type ResearchStep,
  type SkippedSource,
  type Where,
} from './research-format';
import {
  NOTE_PASSAGE_CHARS,
  RESEARCH_PLANS_PER_HOUR,
  SOURCES_PER_STEP,
  researchCeilings,
} from './research-limits';
import {
  NOTE_INSTRUCTIONS,
  REPORT_INSTRUCTIONS,
  noteUserText,
  planInstructions,
  planUserText,
  readNote,
  readPlan,
  reportUserText,
} from './research-prompts';
import {
  has,
  localNoteText,
  localPace,
  localPlanText,
  localReportText,
  streamLocalText,
  waitLocal,
} from './research-local';

const AUTHOR = {
  select: { id: true, username: true, full_name: true, avatar_url: true },
} as const;
/** A run no server has written for this long is no longer running anywhere. */
export const STALE_MS = 120_000;
const HEARTBEAT_MS = 20_000;
const CHECKPOINT_MS = 700;
const REPORT_SAVE_MS = 3_000;
const CALL_TIMEOUT_MS = 180_000;
const PLAN_TOKENS = 1_200;
const NOTE_TOKENS = 1_500;
const REPORT_TOKENS = 6_000;

/** A source read in this run, with the text the model reads (kept in memory only). */
type ReadSource = ResearchSource & { text: string };

/** A candidate found by a search, before it is read. */
interface Candidate {
  key: string;
  kind: ResearchSource['kind'];
  title: string;
  url: string | null;
  site: string;
  date: string | null;
  /** Text already in hand: an abstract, a passage of the chat's PDFs. */
  text: string | null;
  read: ResearchSource['read'];
  paper: ResearchSource['paper'];
  pdf: {
    id: string;
    page: number;
    start: number | null;
    end: number | null;
  } | null;
  /** A stretch of a recording's transcript in the chat. */
  recording?: { id: string; startMs: number; endMs: number } | null;
}

interface Run {
  id: string;
  chatId: string;
  userId: string;
  record: ResearchRecord;
  /** The report as written so far. */
  report: string;
  texts: Map<string, string>;
  /** Each candidate read in this run, by its key, with the label it was read as. */
  seen: Map<string, string | null>;
  route: ChatRoute;
  ticket: UsageTicket | null;
  research: AbortController;
  writing: AbortController;
  stop: 'write' | 'stop' | null;
  stoppedBy: string | null;
  /** Which ceiling ended the searching before every step ran, as the finished report's note; null when none did. */
  cut: string | null;
  deadline: number;
  webSearches: number;
  failures: number;
  dirty: boolean;
  saving: Promise<void>;
  timer: NodeJS.Timeout | null;
  heartbeat: NodeJS.Timeout | null;
  textSent: number;
  textTimer: NodeJS.Timeout | null;
  lastReportSave: number;
}

/** A cancelled plan is complete as a message (nothing failed or was cut short); a run stopped part way, or interrupted, is stopped. */
const statusOf = (phase: ResearchPhase) =>
  phase === 'failed'
    ? 'failed'
    : phase === 'stopped' || phase === 'interrupted'
      ? 'stopped'
      : 'complete';

/** A run's held count as the message keeps it (`messages.research_counted`). */
const heldCount = (ticket: UsageTicket) =>
  JSON.stringify({
    measure: ticket.measure,
    period: ticket.period.toISOString(),
    amount: ticket.amount,
  });

/** The held count read back; null for a message that holds none, or whose hold cannot be read (nothing is then given back). */
function readHeld(
  stored: string | null | undefined,
): { measure: UsageTicket['measure']; period: Date; amount: number } | null {
  if (!stored) return null;
  try {
    const value = JSON.parse(stored) as Record<string, unknown>;
    const period = new Date(String(value.period));
    if (
      (value.measure !== 'messages' && value.measure !== 'messages_own_key') ||
      !Number.isFinite(period.getTime()) ||
      !Number.isInteger(value.amount) ||
      (value.amount as number) <= 0
    )
      return null;
    return {
      measure: value.measure,
      period,
      amount: value.amount as number,
    };
  } catch {
    return null;
  }
}

@Injectable()
export class ResearchService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(ResearchService.name);
  private readonly runs = new Map<string, Run>();
  /** Plans proposed by one person in an hour; replaced in tests. */
  planLimit = new UserRateLimit(RESEARCH_PLANS_PER_HOUR, 3_600_000);
  /** Calls one model and gathers its text; replaced in tests so no provider is ever called. */
  callModel: AiChatService['streamModel'];
  /** The clock, replaced in tests. */
  now: () => number = Date.now;
  /** Scales the local test model's pauses; tests set it to 0. */
  localPaceScale = 1;
  /** This server copy, so a run's record says which copy writes it. */
  readonly server = randomUUID();

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly chat: AiChatService,
    private readonly usage: AiUsageService,
    private readonly web: WebSearchService,
    private readonly reader: PageReader,
    private readonly papers: PapersService,
    private readonly library: LibraryService,
    @Optional() private readonly live?: LiveEvents,
    /** Tells the person who asked when the run finished or failed while they were elsewhere (notifications/notification-triggers.service.ts). */
    @Optional() private readonly notify?: NotificationTriggers,
  ) {
    this.callModel = (route, prompt, onText, signal, meter) =>
      this.chat.streamModel(route, prompt, onText, signal, meter);
  }

  async onApplicationBootstrap() {
    // Runs this server was writing before it restarted cannot continue: they are marked interrupted, their findings kept.
    await this.sweep().catch((error: unknown) =>
      this.logger.warn(
        `Could not check for interrupted research runs: ${(error as Error)?.message}`,
      ),
    );
  }

  onModuleDestroy() {
    for (const run of this.runs.values()) {
      if (run.timer) clearTimeout(run.timer);
      if (run.heartbeat) clearInterval(run.heartbeat);
      if (run.textTimer) clearTimeout(run.textTimer);
    }
  }

  /** Where a run in this chat can look: the indexes and the library always, the web when search is set up, the chat's PDFs and transcribed recordings when it has some. */
  private async availableFor(
    chatId: string,
  ): Promise<{ available: Where[]; papers: string[]; recordings: string[] }> {
    const [pdfs, recordings] = await Promise.all([
      this.prisma.pDF
        .findMany({
          where: { chat_id: chatId, is_active: true, deleted_at: null },
          select: { file_name: true },
          take: 12,
        })
        .catch(() => [] as { file_name: string }[]),
      this.prisma.recording
        .findMany({
          where: { chat_id: chatId, status: 'ready', deleted_at: null },
          select: { title: true },
          take: 12,
        })
        .catch(() => [] as { title: string }[]),
    ]);
    const available: Where[] = ['papers'];
    if (this.web.availability().available) available.push('web');
    if (pdfs?.length || recordings?.length) available.push('chat');
    available.push('library');
    return {
      available,
      papers: (pdfs ?? []).map((pdf) => pdf.file_name),
      recordings: (recordings ?? []).map((recording) => recording.title),
    };
  }

  /** GET /ai/research: what this person's plan allows a run, and where a run can look. */
  async options(userId: string) {
    const allowance = await this.chat.plans.allowance(userId);
    const ceilings = researchCeilings(allowance.plan);
    const web = this.web.availability();
    const running = [...this.runs.values()].find(
      (run) => run.userId === userId && !ENDED.has(run.record.phase),
    );
    return {
      plan: allowance.plan,
      plan_name: allowance.name,
      ceilings,
      messages: ceilings.sub_questions + ceilings.follow_ups,
      web,
      running: running
        ? { chat_id: running.chatId, message_id: running.id }
        : null,
    };
  }

  private name(
    user: { full_name?: string | null; username?: string | null } | null,
  ) {
    return user?.full_name || user?.username || 'Someone';
  }

  /** POST /chats/:id/research: stores the question and the proposed plan. Nothing is searched. */
  async propose(
    userId: string,
    chatId: string,
    body: {
      content?: string;
      regenerate_of?: string;
      client_message_id?: string;
      provider?: string;
      model?: string;
    },
    except: string | null,
  ) {
    // Research again: the question of a run that has ended, planned afresh and stored beside the old run as another version of the reply. No second question is stored.
    const again = body.regenerate_of
      ? await this.questionOfEndedRun(chatId, body.regenerate_of)
      : null;
    const content = (again?.content ?? body.content ?? '').trim();
    if (!content) throw new BadRequestException('Write a research question.');
    const route = await this.chat.route(userId, {
      provider: body.provider,
      model: body.model,
    });
    if (!again && body.client_message_id) {
      // deleted: a message sent once is not sent again even when it has since been deleted (its id is still taken in the chat).
      const existing = await this.prisma.message.findFirst({
        where: { chat_id: chatId, client_message_id: body.client_message_id },
        select: { id: true },
      });
      if (existing)
        throw new ConflictException({
          message: 'This message was already sent. Reload the chat to see it.',
          code: 'duplicate',
          user_message_id: existing.id,
          assistant_message_id: null,
        });
    }
    const limited = this.planLimit.take(userId, this.now());
    if (!limited.ok)
      throw new HttpException(
        {
          message: `You have proposed many research plans this hour. Wait ${Math.ceil(limited.retryAfter / 60)} minutes, then try again.`,
          code: 'rate_limited',
          retry_after: limited.retryAfter,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    this.chat.takeLimits(userId, 1);
    const [allowance, user, where] = await Promise.all([
      this.chat.plans.allowance(userId),
      this.prisma.user.findUnique({
        where: { id: userId },
        select: { full_name: true, username: true },
      }),
      this.availableFor(chatId),
    ]);
    const ceilings = researchCeilings(allowance.plan);
    const question =
      again ??
      (await this.prisma.message.create({
        data: {
          chat_id: chatId,
          user_id: userId,
          role: 'user',
          content,
          client_message_id: body.client_message_id ?? null,
        },
        include: { user: AUTHOR },
      }));
    // The plan: one model call, recorded as usage, never counted against the month.
    const meter: Meter = { requests: 0, inputTokens: 0, outputTokens: 0 };
    let planText = '';
    const started = this.now();
    let failure: string | null = null;
    try {
      if (route.source === 'local') {
        meter.requests = 1;
        await waitLocal(
          localPace(content).plan * this.localPaceScale,
          new AbortController().signal,
        );
        planText = localPlanText(
          content,
          ceilings.sub_questions,
          where.available,
        );
      } else
        planText = await this.complete(
          {
            ...route,
            maxOutputTokens: Math.min(route.maxOutputTokens, PLAN_TOKENS),
          },
          {
            system: planInstructions(ceilings.sub_questions, where.available),
            messages: [
              {
                role: 'user',
                content: planUserText(content, {
                  papers: where.papers,
                  recordings: where.recordings,
                  library: true,
                }),
              },
            ],
          },
          new AbortController().signal,
          meter,
        );
    } catch (error) {
      failure =
        error instanceof ChatFailure
          ? error.message
          : this.chat.describe(error, this.providerName(route), route).message;
    }
    if (meter.requests > 0)
      await this.usage.record({
        userId,
        provider: route.provider,
        model: route.model,
        requests: meter.requests,
        inputTokens: meter.inputTokens,
        outputTokens: meter.outputTokens,
        durationMs: this.now() - started,
        ok: !failure,
        keySource: route.source,
      });
    // A plan that cannot be read, or a model that failed, leaves one step: the question itself, looked for everywhere this run can look.
    const read = failure
      ? null
      : readPlan(
          planText,
          Math.max(ceilings.sub_questions, 12),
          where.available,
        );
    const steps = (
      read?.steps ?? [
        {
          id: 'q1',
          question:
            content
              .replace(/\[[a-z-]+\]/gi, '')
              .replace(/\s+/g, ' ')
              .trim()
              .slice(0, 300) || content.slice(0, 300),
          where: [...where.available],
          state: 'pending' as const,
          round: 0,
          parent: null,
          note: null,
          read: 0,
        },
      ]
    ).slice(0, ceilings.sub_questions);
    const cut = (read?.steps.length ?? 0) > ceilings.sub_questions;
    const nowIso = new Date(this.now()).toISOString();
    const record: ResearchRecord = {
      v: 1,
      phase: 'proposed',
      question: content,
      title:
        read?.title ??
        (content.length > 80 ? `${content.slice(0, 77)}…` : content),
      asked_by: { id: userId, name: this.name(user) },
      model: {
        provider: route.provider,
        provider_name: this.providerName(route),
        model: route.model,
        name: route.modelName,
        source: route.source,
        requested_provider: body.provider ?? null,
        requested_model: body.model ?? null,
      },
      plan: { id: allowance.plan, name: allowance.name },
      ceilings,
      available: where.available,
      steps,
      sources: [],
      skipped: [],
      notes: [],
      uncertain: [],
      used: {
        model_calls: 0,
        sources: 0,
        follow_ups: 0,
        rounds: 0,
        input_tokens: meter.inputTokens,
        output_tokens: meter.outputTokens,
      },
      counted: null,
      created_at: nowIso,
      started_at: null,
      ended_at: null,
      beat_at: nowIso,
      note: failure
        ? `The plan could not be written (${failure.replace(/\.$/, '')}); edit this step.`
        : cut
          ? `Cut to ${ceilings.sub_questions} sub-questions, the most on ${allowance.name}.`
          : null,
      development: this.web.availability().development,
    };
    const reply = await this.prisma.message.create({
      data: {
        chat_id: chatId,
        user_id: userId,
        role: 'assistant',
        content: withResearch(planMarkdown(record), record),
        parent_message_id: question.id,
        model: route.model,
        provider: route.provider,
        status: 'complete',
        key_source: route.source,
      },
      include: { user: AUTHOR },
    });
    // trash: the chat was checked with assertChatAccess by the route just before; this only counts the two messages on it.
    await this.prisma.chat.update({
      where: { id: chatId },
      data: {
        last_active_at: new Date(),
        total_messages_count: { increment: again ? 1 : 2 },
        ...(again ? {} : { user_messages_count: { increment: 1 } }),
        assistant_messages_count: { increment: 1 },
      },
    });
    if (!again)
      void this.live?.message(chatId, question.id, 'message.created', {
        client_message_id: body.client_message_id ?? null,
        except: except ?? undefined,
      });
    void this.live?.message(chatId, reply.id, 'message.created', {
      except: except ?? undefined,
    });
    return {
      user_message: { ...question, sources: [] },
      assistant_message: { ...reply, sources: [] },
    };
  }

  /** The question a run answered, for researching it again. Only a run that has ended: a plan still waiting is approved or cancelled first, and a run still going is stopped first, so one question never has two runs at once. */
  private async questionOfEndedRun(chatId: string, messageId: string) {
    const old = await this.prisma.message.findFirst({
      where: {
        id: messageId,
        chat_id: chatId,
        role: 'assistant',
        ...LIVE_MESSAGE,
      },
      select: { content: true, parent_message_id: true },
    });
    const record = old ? readResearch(old.content) : null;
    if (!old || !record)
      throw new NotFoundException(
        'That reply is not a research run in this chat, so it cannot be researched again.',
      );
    if (!ENDED.has(record.phase))
      throw new ConflictException(
        record.phase === 'proposed'
          ? 'This plan is still waiting. Approve it or cancel it first.'
          : 'This run is still going. Stop it first.',
      );
    const question = old.parent_message_id
      ? await this.prisma.message.findFirst({
          where: {
            id: old.parent_message_id,
            chat_id: chatId,
            role: 'user',
            ...LIVE_MESSAGE,
          },
          include: { user: AUTHOR },
        })
      : null;
    if (!question)
      throw new BadRequestException(
        'The question this run answered is gone, so it cannot be researched again.',
      );
    return question;
  }

  private providerName(route: ChatRoute) {
    return route.provider === LOCAL_PROVIDER
      ? 'Local'
      : route.source === 'platform'
        ? 'Axya'
        : (PROVIDERS[route.provider]?.name ?? route.provider);
  }

  /** The run's stored message, checked to be a research run in this chat. */
  private async load(chatId: string, messageId: string) {
    const row = await this.prisma.message.findFirst({
      where: {
        id: messageId,
        chat_id: chatId,
        role: 'assistant',
        ...LIVE_MESSAGE,
      },
    });
    const record = row ? readResearch(row.content) : null;
    if (!row || !record)
      throw new NotFoundException('That research run is not in this chat.');
    return { row, record };
  }

  private assertAsker(userId: string, record: ResearchRecord) {
    if (record.asked_by.id !== userId)
      throw new ForbiddenException(
        `Only ${record.asked_by.name}, who asked, can approve, change, or stop this research run.`,
      );
  }

  private async row(messageId: string) {
    // deleted: reads back a run this service has just loaded or written, to send it to the chat.
    const row = await this.prisma.message.findUnique({
      where: { id: messageId },
      include: { user: AUTHOR, sources: { orderBy: { position: 'asc' } } },
    });
    return row;
  }

  /** POST …/research/:messageId/approve: the plan as approved (edited or not), the month's messages taken, and the run started. */
  async approve(
    userId: string,
    chatId: string,
    messageId: string,
    body: { sub_questions?: unknown },
  ) {
    const { record } = await this.load(chatId, messageId);
    this.assertAsker(userId, record);
    if (record.phase !== 'proposed')
      throw new ConflictException(
        record.phase === 'cancelled'
          ? 'This plan was cancelled. Ask again to start a new one.'
          : 'This plan was already approved.',
      );
    if (this.runs.has(messageId))
      throw new ConflictException('This plan was already approved.');
    const busy = [...this.runs.values()].find(
      (run) => run.userId === userId && !ENDED.has(run.record.phase),
    );
    if (busy)
      throw new ConflictException({
        message:
          'You have a research run going already. Stop it or wait for it to finish, then approve this one.',
        code: 'research_busy',
        chat_id: busy.chatId,
        message_id: busy.id,
      });
    const allowance = await this.chat.plans.allowance(userId);
    const ceilings = researchCeilings(allowance.plan);
    const where = await this.availableFor(chatId);
    let steps = record.steps;
    if (body.sub_questions !== undefined) {
      const checked = checkPlanEdit(
        body.sub_questions,
        ceilings,
        where.available,
      );
      if (!checked.ok)
        throw new HttpException(
          { message: checked.message, code: 'plan_invalid' },
          HttpStatus.BAD_REQUEST,
        );
      steps = checked.steps;
    }
    steps = steps.slice(0, ceilings.sub_questions).map((step) => ({
      ...step,
      where: step.where.filter((w) => where.available.includes(w)).length
        ? step.where.filter((w) => where.available.includes(w))
        : [...where.available],
    }));
    const route = await this.chat.route(userId, {
      provider: record.model.requested_provider,
      model: record.model.requested_model,
    });
    this.chat.takeLimits(userId, 1);
    const amount = steps.length + ceilings.follow_ups;
    const ticket = await this.chat.plans
      .take(
        userId,
        route.source === 'own' ? 'messages_own_key' : 'messages',
        amount,
      )
      .catch((error: unknown) => {
        throw this.monthRefusal(error, amount, ceilings.follow_ups);
      });
    const nowIso = new Date(this.now()).toISOString();
    const next: ResearchRecord = {
      ...record,
      phase: 'running',
      steps,
      ceilings,
      plan: { id: allowance.plan, name: allowance.name },
      available: where.available,
      model: {
        ...record.model,
        provider: route.provider,
        provider_name: this.providerName(route),
        model: route.model,
        name: route.modelName,
        source: route.source,
      },
      counted: {
        measure: ticket.measure,
        period: ticket.period.toISOString(),
        amount,
        returned: 0,
      },
      started_at: nowIso,
      beat_at: nowIso,
      note: null,
      development: this.web.availability().development,
    };
    const run: Run = {
      id: messageId,
      chatId,
      userId,
      record: next,
      report: '',
      texts: new Map(),
      seen: new Map(),
      route,
      ticket,
      research: new AbortController(),
      writing: new AbortController(),
      stop: null,
      stoppedBy: null,
      cut: null,
      deadline: this.now() + ceilings.minutes * 60_000,
      webSearches: 0,
      failures: 0,
      dirty: false,
      saving: Promise.resolve(),
      timer: null,
      heartbeat: null,
      textSent: 0,
      textTimer: null,
      lastReportSave: 0,
    };
    this.runs.set(messageId, run);
    // What was counted is kept beside the message, not only in its text: the text is the asker's to edit, and the count given back later is read from here.
    try {
      await this.prisma.message.update({
        where: { id: messageId },
        data: { research_counted: heldCount(ticket) },
      });
    } catch (error) {
      this.runs.delete(messageId);
      await this.chat.plans.give(ticket).catch(() => undefined);
      throw error;
    }
    await this.save(run, true);
    run.heartbeat = setInterval(() => {
      run.dirty = true;
      void this.save(run, true);
    }, HEARTBEAT_MS);
    void this.execute(run).catch((error: unknown) =>
      this.logger.error(
        `A research run failed unexpectedly: ${(error as Error)?.message}`,
      ),
    );
    return this.row(messageId);
  }

  /** The plan's refusal said for a run, which asks for several messages at once: how many it can count, how many are left, and what would fit. */
  private monthRefusal(error: unknown, amount: number, followUps: number) {
    if (!(error instanceof PlanLimitException)) return error;
    const body = error.body;
    const left =
      body.limit === null || body.used === null
        ? 0
        : Math.max(0, body.limit - body.used);
    const fits = left - followUps;
    const resets = body.resets_at
      ? ` They reset on ${dayAndMonth(new Date(body.resets_at))}`
      : ' They reset next month';
    return new PlanLimitException({
      ...body,
      requested: amount,
      message: `This run can count up to ${amount} monthly messages (one for each sub-question and follow-up it researches), and the ${body.plan_name} plan has ${left} left this month.${fits >= 1 ? ` Keep ${fits === 1 ? 'one sub-question' : `${fits} sub-questions`} to fit.` : ''}${resets}${body.upgrade ? ', or upgrade for more.' : '.'}`,
    });
  }

  /** POST …/research/:messageId/cancel: a plan that will not run. Nothing was spent beyond the plan. */
  async cancel(userId: string, chatId: string, messageId: string) {
    const { record } = await this.load(chatId, messageId);
    this.assertAsker(userId, record);
    if (record.phase !== 'proposed')
      throw new ConflictException(
        'Only a plan that has not started can be cancelled; stop the run instead.',
      );
    const next: ResearchRecord = {
      ...record,
      phase: 'cancelled',
      ended_at: new Date(this.now()).toISOString(),
      note: 'Cancelled before anything was searched.',
    };
    await this.prisma.message.update({
      where: { id: messageId },
      data: {
        content: withResearch(
          `${planMarkdown(next)}\n\n_Cancelled before it ran._`,
          next,
        ),
        status: statusOf('cancelled'),
      },
    });
    void this.live?.message(chatId, messageId, 'message.updated');
    return this.row(messageId);
  }

  /** POST …/research/:messageId/stop: `write` ends the searching and writes the report from what was found; otherwise everything stops now and the findings so far are kept. */
  async stop(
    userId: string,
    chatId: string,
    messageId: string,
    write: boolean,
  ) {
    const { record } = await this.load(chatId, messageId);
    this.assertAsker(userId, record);
    const run = this.runs.get(messageId);
    if (!run || ENDED.has(run.record.phase)) {
      if (ENDED.has(record.phase)) return this.row(messageId);
      // Not running on this server: it is interrupted (or running on another copy, which a page cannot stop from here).
      await this.interruptIfStale(chatId, messageId, true);
      return this.row(messageId);
    }
    run.stoppedBy = record.asked_by.name;
    if (write && run.record.phase === 'running') {
      run.stop = 'write';
      run.research.abort();
    } else {
      run.stop = 'stop';
      run.research.abort();
      run.writing.abort();
    }
    await run.saving;
    return this.row(messageId);
  }

  /** GET …/research/:messageId: the run as it stands, from memory when this server runs it; a run nobody has written for two minutes is marked interrupted first. */
  async get(chatId: string, messageId: string) {
    await this.load(chatId, messageId);
    const run = this.runs.get(messageId);
    if (run) {
      const row = await this.row(messageId);
      return row ? { ...row, content: this.contentOf(run) } : row;
    }
    await this.interruptIfStale(chatId, messageId, false);
    return this.row(messageId);
  }

  /** The message text for a run as it stands. */
  private contentOf(run: Run): string {
    const record = run.record;
    const text =
      record.phase === 'proposed' || record.phase === 'running'
        ? planMarkdown(record)
        : record.phase === 'writing' || record.phase === 'complete'
          ? run.report
          : keptMarkdown(run.report, record);
    return withResearch(text, record);
  }

  /** Writes the run's message now (`force`), or within CHECKPOINT_MS, coalescing changes; then tells the chat. */
  private save(run: Run, force = false): Promise<void> {
    run.dirty = true;
    const write = async () => {
      if (!run.dirty) return;
      run.dirty = false;
      run.record = {
        ...run.record,
        beat_at: new Date(this.now()).toISOString(),
      };
      try {
        await this.prisma.message.update({
          where: { id: run.id },
          data: {
            content: this.contentOf(run),
            status: statusOf(run.record.phase),
          },
        });
        void this.live?.message(run.chatId, run.id, 'message.updated');
      } catch (error) {
        this.logger.warn(
          `A research run could not be saved: ${(error as Error)?.message}`,
        );
      }
    };
    if (force) {
      if (run.timer) clearTimeout(run.timer);
      run.timer = null;
      run.saving = run.saving.then(write, write);
      return run.saving;
    }
    if (!run.timer)
      run.timer = setTimeout(() => {
        run.timer = null;
        run.saving = run.saving.then(write, write);
      }, CHECKPOINT_MS);
    return run.saving;
  }

  private setStep(
    run: Run,
    id: string,
    change: Partial<ResearchStep>,
    force = false,
  ) {
    run.record = {
      ...run.record,
      steps: run.record.steps.map((step) =>
        step.id === id ? { ...step, ...change } : step,
      ),
    };
    return this.save(run, force);
  }

  private pause(run: Run, ms: number) {
    return run.route.source === 'local' && this.localPaceScale > 0
      ? waitLocal(ms * this.localPaceScale, run.research.signal)
      : Promise.resolve();
  }

  /** The whole run: the steps, the follow-ups, then the report. Never throws. */
  private async execute(run: Run): Promise<void> {
    const pace = localPace(run.record.question);
    try {
      const planned = run.record.steps.filter((step) => step.round === 0);
      for (const step of planned) {
        if (!(await this.canGoOn(run, step))) break;
        await this.researchStep(run, step, pace, planned[0].id === step.id);
      }
      // Follow-ups where the notes show a gap, round by round, within the ceilings.
      for (let round = 1; round <= run.record.ceilings.rounds; round++) {
        if (run.research.signal.aborted || this.overTime(run)) break;
        const left =
          run.record.ceilings.follow_ups - run.record.used.follow_ups;
        if (left <= 0) break;
        const previous = run.record.steps.filter(
          (step) => step.round === round - 1 && step.state === 'done',
        );
        const gaps = previous.flatMap((step) =>
          (run.record.notes.find((n) => n.step === step.id)?.gaps ?? []).map(
            (gap) => ({ gap, parent: step }),
          ),
        );
        const unique = gaps
          .filter(
            (entry, index) =>
              gaps.findIndex(
                (other) => other.gap.toLowerCase() === entry.gap.toLowerCase(),
              ) === index,
          )
          .slice(0, left);
        if (!unique.length) break;
        const added: ResearchStep[] = unique.map((entry, index) => ({
          id: `f${run.record.used.follow_ups + index + 1}`,
          question: entry.gap,
          where: entry.parent.where,
          state: 'pending',
          round,
          parent: entry.parent.id,
          note: null,
          read: 0,
        }));
        run.record = {
          ...run.record,
          steps: [...run.record.steps, ...added],
          used: {
            ...run.record.used,
            follow_ups: run.record.used.follow_ups + added.length,
            rounds: round,
          },
        };
        await this.save(run, true);
        for (const step of added) {
          if (!(await this.canGoOn(run, step))) break;
          await this.researchStep(run, step, pace, false);
        }
      }
    } catch (error) {
      if (!run.research.signal.aborted)
        this.logger.error(
          `Research steps failed: ${(error as Error)?.message}`,
        );
    }
    // Steps that never ran are skipped with no note of their own: why the run ended is one fact, said once, in the run's note.
    const unfinished = (step: ResearchStep) =>
      step.state === 'pending' ||
      step.state === 'searching' ||
      step.state === 'reading' ||
      step.state === 'noting';
    if (run.record.steps.some(unfinished) && !run.stop && run.failures < 2)
      run.cut = this.overTime(run)
        ? `Searching ended at the ${run.record.ceilings.minutes}-minute ceiling.`
        : this.callsSpent(run)
          ? `Searching ended at the ${run.record.ceilings.model_calls}-call ceiling.`
          : null;
    run.record = {
      ...run.record,
      steps: run.record.steps.map((step) =>
        unfinished(step) ? { ...step, state: 'skipped', note: null } : step,
      ),
    };
    if (run.stop === 'stop')
      return this.finish(
        run,
        'stopped',
        `Stopped by ${run.stoppedBy ?? 'the person who asked'}.`,
      );
    if (run.failures >= 2)
      return this.finish(run, 'failed', 'The model failed twice in a row.');
    if (!run.record.sources.length)
      return this.finish(
        run,
        'failed',
        'Nothing could be read, so no report was written.',
      );
    await this.writeReport(run);
  }

  private overTime(run: Run) {
    return this.now() >= run.deadline;
  }

  /** Whether another step may run: not stopped, within time, and with model calls left for its note and the report. */
  private async canGoOn(run: Run, step: ResearchStep): Promise<boolean> {
    if (run.research.signal.aborted || run.failures >= 2) return false;
    if (this.overTime(run)) return false;
    if (this.callsSpent(run)) {
      await this.setStep(run, step.id, { state: 'skipped', note: null });
      return false;
    }
    return true;
  }

  /** Whether the model calls left would not cover another step's note and the report. */
  private callsSpent(run: Run) {
    return run.record.used.model_calls + 2 > run.record.ceilings.model_calls;
  }

  private skip(run: Run, entry: SkippedSource) {
    if (run.record.skipped.length >= 80) return;
    run.record = { ...run.record, skipped: [...run.record.skipped, entry] };
  }

  /** One sub-question: search where it says, read the best few, take a note. */
  private async researchStep(
    run: Run,
    step: ResearchStep,
    pace: ReturnType<typeof localPace>,
    first: boolean,
  ) {
    const query = queryOf(step.question) ?? step.question.slice(0, 200);
    await this.setStep(run, step.id, { state: 'searching' }, true);
    await this.pause(run, pace.search);
    const candidates = await this.search(run, step, query);
    if (run.research.signal.aborted) return;
    await this.setStep(run, step.id, { state: 'reading' }, true);
    const fresh = candidates.filter((c) => !run.seen.has(c.key));
    const room = Math.max(
      0,
      run.record.ceilings.sources - run.record.used.sources,
    );
    const take = fresh.slice(0, Math.min(SOURCES_PER_STEP, room));
    for (const extra of fresh.slice(take.length, take.length + 2))
      if (room <= take.length)
        this.skip(run, {
          title: extra.title,
          url: extra.url,
          kind: extra.kind,
          reason: 'ceiling',
          message: `Not read: the ${run.record.ceilings.sources}-source ceiling.`,
          step: step.id,
        });
    const read: ReadSource[] = [];
    // Sources an earlier step already read that this one found too: given to its note again, not read or counted again.
    const again: ReadSource[] = candidates
      .map((c) => run.seen.get(c.key))
      .filter((label): label is string => !!label)
      .filter((label, index, all) => all.indexOf(label) === index)
      .slice(0, 2)
      .flatMap((label) => {
        const source = run.record.sources.find((s) => s.label === label);
        const text = run.texts.get(label);
        return source && text ? [{ ...source, text }] : [];
      });
    let pdfTried = false;
    for (const candidate of take) {
      if (run.research.signal.aborted || this.overTime(run)) break;
      run.seen.set(candidate.key, null);
      await this.pause(run, pace.read);
      const tryPdf =
        !pdfTried &&
        candidate.kind === 'paper' &&
        !!candidate.paper?.pdf_url &&
        candidate.paper.is_open;
      if (tryPdf) pdfTried = true;
      const source = await this.read(run, step, candidate, query, tryPdf);
      if (!source) continue;
      run.seen.set(candidate.key, source.label);
      read.push(source);
      const { text: readText, ...kept } = source;
      run.record = {
        ...run.record,
        sources: [...run.record.sources, kept],
        used: { ...run.record.used, sources: run.record.used.sources + 1 },
      };
      run.texts.set(source.label, readText);
      await this.setStep(run, step.id, { read: read.length });
    }
    if (run.research.signal.aborted) return;
    await this.setStep(
      run,
      step.id,
      { state: 'noting', read: read.length },
      true,
    );
    await this.pause(run, pace.note);
    const given = [...read, ...again];
    if (!given.length) {
      await this.setStep(
        run,
        step.id,
        {
          state: 'done',
          note: nothingReadNote(candidates.length, take.length),
        },
        true,
      );
      run.record = {
        ...run.record,
        notes: [...run.record.notes, { step: step.id, findings: [], gaps: [] }],
      };
      return;
    }
    let text = '';
    const meter: Meter = { requests: 0, inputTokens: 0, outputTokens: 0 };
    const started = this.now();
    let failed: string | null = null;
    try {
      if (run.route.source === 'local') {
        meter.requests = 1;
        text = localNoteText(run.record.question, step, given, first);
      } else
        text = await this.complete(
          {
            ...run.route,
            maxOutputTokens: Math.min(run.route.maxOutputTokens, NOTE_TOKENS),
          },
          {
            system: NOTE_INSTRUCTIONS,
            messages: [
              {
                role: 'user',
                content: noteUserText(run.record.question, step, given),
              },
            ],
          },
          run.research.signal,
          meter,
        );
    } catch (error) {
      if (run.research.signal.aborted) return;
      failed =
        error instanceof ChatFailure
          ? error.message
          : this.chat.describe(error, run.record.model.provider_name, run.route)
              .message;
    }
    await this.recordCall(run, meter, started, !failed);
    if (failed) {
      run.failures += 1;
      // A second step failing for the reason the one before it gave says so, not the same sentence again.
      const repeats =
        run.failures > 1 &&
        run.record.steps.some(
          (other) => other.state === 'failed' && other.note === failed,
        );
      await this.setStep(
        run,
        step.id,
        { state: 'failed', note: repeats ? 'Failed the same way.' : failed },
        true,
      );
      return;
    }
    run.failures = 0;
    const note = readNote(
      text,
      step.id,
      given.map((s) => s.label),
    );
    run.record = {
      ...run.record,
      notes: [...run.record.notes.filter((n) => n.step !== step.id), note],
    };
    // The sources read are listed under the step, so its note says only what came of them.
    const readWords = again.length ? `${again.length} read earlier` : '';
    await this.setStep(
      run,
      step.id,
      {
        state: 'done',
        note: `${readWords ? `${readWords}, ` : ''}${note.findings.length === 1 ? '1 finding' : `${note.findings.length} findings`}${note.gaps.length ? `, ${note.gaps.length === 1 ? 'a gap' : `${note.gaps.length} gaps`} to follow up` : ''}.`,
      },
      true,
    );
  }

  private async recordCall(
    run: Run,
    meter: Meter,
    started: number,
    ok: boolean,
  ) {
    if (!meter.requests) return;
    run.record = {
      ...run.record,
      used: {
        ...run.record.used,
        model_calls: run.record.used.model_calls + 1,
        input_tokens: run.record.used.input_tokens + meter.inputTokens,
        output_tokens: run.record.used.output_tokens + meter.outputTokens,
      },
    };
    await this.usage.record({
      userId: run.userId,
      provider: run.route.provider,
      model: run.route.model,
      requests: meter.requests,
      inputTokens: meter.inputTokens,
      outputTokens: meter.outputTokens,
      durationMs: this.now() - started,
      ok,
      keySource: run.route.source,
    });
  }

  /** Searches every place a step names, each failure kept as a skipped search; the results interleaved, best of each first. */
  private async search(
    run: Run,
    step: ResearchStep,
    query: string,
  ): Promise<Candidate[]> {
    const lists: Candidate[][] = await Promise.all(
      step.where.map(async (where): Promise<Candidate[]> => {
        try {
          if (where === 'web') return await this.searchWeb(run, query);
          if (where === 'papers')
            return await this.searchPapers(run, step, query);
          if (where === 'chat') return await this.searchChat(run, step);
          return await this.searchLibrary(run, query);
        } catch (error) {
          const message =
            error instanceof WebSearchError
              ? error.message
              : `The search of ${where === 'library' ? 'your library' : where === 'chat' ? 'this chat’s papers and recordings' : where} failed.`;
          this.skip(run, {
            title: `${where === 'web' ? 'Web search' : where === 'papers' ? 'Paper search' : where === 'chat' ? 'This chat’s papers and recordings' : 'Your library'}: ${query}`,
            url: null,
            kind: 'search',
            reason: 'search_failed',
            message,
            step: step.id,
          });
          return [];
        }
      }),
    );
    const out: Candidate[] = [];
    for (
      let i = 0;
      out.length < 12 && lists.some((list) => i < list.length);
      i++
    )
      for (const list of lists) if (list[i]) out.push(list[i]);
    return out;
  }

  private async searchWeb(run: Run, query: string): Promise<Candidate[]> {
    run.webSearches += 1;
    if (
      run.route.source === 'local' &&
      has(run.record.question, 'research-fail') &&
      run.webSearches === 2
    )
      throw new WebSearchError(
        'failed',
        'The development search source failed on purpose on the run’s second web search, because the question said [research-fail].',
      );
    // On the person's own model key nothing else counts the search, which runs on Axya's search key (common/plan-limits.service.ts).
    if (
      run.route.source === 'own' &&
      !this.web.development &&
      !(await this.chat.plans.takeOwnKeySearch(run.userId))
    )
      throw new WebSearchError(
        'rate_limited',
        `You have used today’s ${OWN_KEY_WEB_SEARCHES_PER_DAY} web searches with your own model key, so the web was not searched.`,
      );
    const results = await this.web.search(query, {
      count: 5,
      question: run.record.question,
    });
    return results.map((result) => ({
      key: `url:${result.url}`,
      kind: 'web',
      title: result.title,
      url: result.url,
      site: result.site,
      date: result.date,
      text: null,
      read: 'page',
      paper: null,
      pdf: null,
    }));
  }

  private async searchPapers(
    run: Run,
    step: ResearchStep,
    query: string,
  ): Promise<Candidate[]> {
    const answer = await this.papers.search({
      q: query.slice(0, 300),
      page: 1,
      per_page: 6,
      sort: 'relevance',
    });
    if (
      answer.sources.length &&
      answer.sources.every((source) => source.status !== 'ok')
    )
      this.skip(run, {
        title: `Paper search: ${query}`,
        url: null,
        kind: 'search',
        reason: 'search_failed',
        message: 'None of the scholarly indexes answered.',
        step: step.id,
      });
    return [...answer.results]
      .sort((a, b) => Number(!!b.abstract) - Number(!!a.abstract))
      .slice(0, 4)
      .flatMap((paper): Candidate[] => {
        const url = httpsAddress(paper.url, paper.doi);
        if (!paper.abstract) return [];
        const byline = [
          paper.authors.slice(0, 4).join(', '),
          paper.venue,
          paper.year,
        ]
          .filter(Boolean)
          .join('. ');
        return [
          {
            key: `paper:${paper.doi ?? paper.id}`,
            kind: 'paper',
            title: paper.title,
            url,
            site:
              paper.venue ??
              (paper.arxiv_id ? 'arXiv' : url ? siteOf(url) : 'Index'),
            date: paper.year ? String(paper.year) : null,
            text: `${paper.title}. ${byline}.\n\nAbstract: ${cleanAbstract(paper.abstract)}`,
            read: 'abstract',
            paper: paperFields(paper),
            pdf: null,
          },
        ];
      });
  }

  private async searchChat(run: Run, step: ResearchStep): Promise<Candidate[]> {
    const found: OfferedSource[] = await this.chat.findSources({
      userId: run.userId,
      chatId: run.chatId,
      question: step.question,
      quoted: [],
    });
    // The chat's papers and its recordings' transcripts, best first: at most two passages of papers and two stretches of recordings for one step. A linked file is offered to ordinary answers only.
    const papers = found
      .filter((s) => s.kind === 'passage' && !s.recording && !s.file)
      .slice(0, 2)
      .map((s): Candidate => ({
        key: `pdf:${s.pdfId}:${s.page}:${s.start ?? 0}`,
        kind: 'pdf',
        title: s.fileName,
        url: null,
        site: s.fileName,
        date: null,
        text: s.text,
        read: 'passage',
        paper: null,
        pdf: { id: s.pdfId, page: s.page, start: s.start, end: s.end },
      }));
    const spoken = found
      .filter((s) => s.kind === 'passage' && s.recording)
      .slice(0, 2)
      .map((s): Candidate => ({
        key: `rec:${s.recording!.id}:${s.recording!.startMs}`,
        kind: 'recording',
        title: s.fileName,
        url: null,
        site: s.fileName,
        date: null,
        text: s.text,
        read: 'passage',
        paper: null,
        pdf: null,
        recording: { ...s.recording! },
      }));
    return [...papers, ...spoken];
  }

  private async searchLibrary(run: Run, query: string): Promise<Candidate[]> {
    const words = query.replace(/"/g, '').split(/\s+/).slice(0, 4).join(' ');
    const page = await this.library.list(run.userId, {
      q: words,
      per_page: 3,
      page: 1,
    });
    return page.items
      .filter((item) => item.paper.abstract)
      .map((item) => ({
        key: `paper:${item.paper.doi ?? item.paper.key}`,
        kind: 'library',
        title: item.paper.title,
        url: httpsAddress(item.paper.url, item.paper.doi),
        site: item.paper.venue ?? 'Your library',
        date: item.paper.year ? String(item.paper.year) : null,
        text: `${item.paper.title}. ${item.paper.authors.slice(0, 4).join(', ')}.\n\nAbstract: ${cleanAbstract(item.paper.abstract)}`,
        read: 'abstract',
        paper: {
          id: item.paper.key,
          doi: item.paper.doi,
          arxiv_id: item.paper.arxiv_id,
          authors: item.paper.authors.slice(0, 8),
          year: item.paper.year,
          venue: item.paper.venue,
          pdf_url: item.paper.pdf_url,
          is_open: item.paper.is_open,
        },
        pdf: null,
      }));
  }

  /** Reads one candidate into a labelled source, or keeps why not. */
  private async read(
    run: Run,
    step: ResearchStep,
    candidate: Candidate,
    query: string,
    tryPdf: boolean,
  ): Promise<ReadSource | null> {
    let text = candidate.text;
    let read = candidate.read;
    let title = candidate.title;
    let site = candidate.site;
    let date = candidate.date;
    if (candidate.kind === 'web' && candidate.url) {
      const page = await this.reader.read(candidate.url);
      if (!page.ok) {
        this.skip(run, {
          title: candidate.title,
          url: candidate.url,
          kind: 'web',
          reason: page.reason,
          message: page.message,
          step: step.id,
        });
        return null;
      }
      text = bestPassage(page.text, query, NOTE_PASSAGE_CHARS);
      read = page.kind === 'pdf' ? 'pdf' : 'page';
      title = page.title || title;
      site = page.site || site;
      date = page.date ?? date;
    } else if (tryPdf && candidate.paper?.pdf_url) {
      const page = await this.reader.read(candidate.paper.pdf_url);
      if (page.ok) {
        text = `${candidate.title}.\n\n${bestPassage(page.text, query, NOTE_PASSAGE_CHARS)}`;
        read = 'pdf';
      } else
        this.skip(run, {
          title: `Full text of ${candidate.title}`,
          url: candidate.paper.pdf_url,
          kind: 'paper',
          reason: page.reason,
          message: `${page.message.replace(/\.$/, '')}; abstract read instead.`,
          step: step.id,
        });
    }
    if (!text?.trim()) {
      this.skip(run, {
        title: candidate.title,
        url: candidate.url,
        kind: candidate.kind,
        reason: 'unreadable',
        message: 'It had no text to read.',
        step: step.id,
      });
      return null;
    }
    const screened = screenText(text);
    const label = `Source ${run.record.sources.length + 1}`;
    return {
      label,
      kind: candidate.kind,
      title,
      url: candidate.url,
      site,
      date,
      snippet: snippetFor(
        screened.text.includes('Abstract: ')
          ? screened.text.slice(screened.text.indexOf('Abstract: ') + 10)
          : screened.text,
      ),
      flagged: screened.flagged,
      read,
      step: step.id,
      paper: candidate.paper,
      pdf_id: candidate.pdf?.id ?? null,
      page: candidate.pdf?.page ?? null,
      start: candidate.pdf?.start ?? null,
      end: candidate.pdf?.end ?? null,
      ...(candidate.recording
        ? {
            recording_id: candidate.recording.id,
            start_ms: candidate.recording.startMs,
            end_ms: candidate.recording.endMs,
          }
        : {}),
      text: screened.text,
    };
  }

  /** Streams the report's text to the chat as `research.text`, every REPLY_TEXT_EVERY_MS. */
  private flushText(run: Run) {
    if (run.textTimer) clearTimeout(run.textTimer);
    run.textTimer = null;
    if (run.textSent >= run.report.length) return;
    this.live?.chat(run.chatId, {
      type: 'research.text',
      message_id: run.id,
      offset: run.textSent,
      delta: run.report.slice(run.textSent),
    });
    run.textSent = run.report.length;
  }

  /** The report: one model call from the notes, streamed to the chat and saved as it goes. */
  private async writeReport(run: Run) {
    run.record = { ...run.record, phase: 'writing' };
    await this.save(run, true);
    const meter: Meter = { requests: 0, inputTokens: 0, outputTokens: 0 };
    const started = this.now();
    const onText = (delta: string) => {
      if (!delta || run.writing.signal.aborted) return;
      run.report += delta;
      run.textTimer ??= setTimeout(
        () => this.flushText(run),
        REPLY_TEXT_EVERY_MS,
      );
      if (this.now() - run.lastReportSave > REPORT_SAVE_MS) {
        run.lastReportSave = this.now();
        void this.prisma.message
          .update({
            where: { id: run.id },
            data: { content: this.contentOf(run) },
          })
          .catch(() => undefined);
      }
    };
    const input = {
      question: run.record.question,
      title: run.record.title,
      steps: run.record.steps,
      notes: run.record.notes,
      sources: run.record.sources,
    };
    let failure: string | null = null;
    try {
      if (run.route.source === 'local') {
        meter.requests = 1;
        await streamLocalText(
          localReportText(input),
          onText,
          run.writing.signal,
          this.localPaceScale > 0
            ? localPace(run.record.question).word * this.localPaceScale
            : 0,
          has(run.record.question, 'research-fail'),
        );
      } else
        await this.callWithTimeout(
          {
            ...run.route,
            maxOutputTokens: Math.min(run.route.maxOutputTokens, REPORT_TOKENS),
          },
          {
            system: REPORT_INSTRUCTIONS,
            messages: [{ role: 'user', content: reportUserText(input) }],
          },
          onText,
          run.writing.signal,
          meter,
        );
      if (!run.writing.signal.aborted && !run.report.trim())
        failure = 'The model sent back an empty report.';
    } catch (error) {
      if (!run.writing.signal.aborted)
        failure =
          error instanceof ChatFailure
            ? error.message
            : this.chat.describe(
                error,
                run.record.model.provider_name,
                run.route,
              ).message;
    }
    this.flushText(run);
    await this.recordCall(
      run,
      meter,
      started,
      !failure && !run.writing.signal.aborted,
    );
    if (run.writing.signal.aborted)
      return this.finish(
        run,
        'stopped',
        `Stopped by ${run.stoppedBy ?? 'the person who asked'} while writing the report.`,
      );
    if (failure)
      return this.finish(run, 'failed', `The report failed: ${failure}`);
    return this.finish(
      run,
      'complete',
      run.stop === 'write' ? 'Written early, from what was found.' : run.cut,
    );
  }

  /** Ends a run: the closing record, cited passages of the chat's PDFs stored as message sources, the unused messages given back, and the last save. */
  private async finish(run: Run, phase: ResearchPhase, note: string | null) {
    if (run.heartbeat) clearInterval(run.heartbeat);
    run.heartbeat = null;
    const researched = run.record.steps.filter(
      (step) => step.state === 'done',
    ).length;
    const counted = run.record.counted;
    const returned = counted ? Math.max(0, counted.amount - researched) : 0;
    // The hold is released in one statement, and only whoever released it gives the unused count back: a run this server finishes and another copy finds stale at the same moment is settled once.
    if (run.ticket && (await this.release(run.id)) && returned > 0)
      await this.chat.plans
        .give({ ...run.ticket, amount: returned })
        .catch(() => undefined);
    run.record = {
      ...run.record,
      phase,
      note,
      uncertain:
        phase === 'complete' ? uncertainOf(run.report) : run.record.uncertain,
      counted: counted ? { ...counted, returned } : null,
      ended_at: new Date(this.now()).toISOString(),
    };
    const cited = run.report.trim() ? this.citedPdfRows(run) : [];
    if (cited.length)
      await this.prisma.messageSource
        .createMany({ data: cited })
        .catch((error: unknown) =>
          this.logger.warn(
            `The report's cited passages were not stored: ${(error as Error)?.message}`,
          ),
        );
    // trash: counts the run's tokens on a chat checked with assertChatAccess when the run was approved.
    await this.prisma.chat
      .update({
        where: { id: run.chatId },
        data: {
          last_active_at: new Date(),
          prompt_tokens_used: { increment: run.record.used.input_tokens },
          completion_tokens_used: { increment: run.record.used.output_tokens },
          total_tokens_used: {
            increment:
              run.record.used.input_tokens + run.record.used.output_tokens,
          },
        },
      })
      .catch(() => undefined);
    await this.save(run, true);
    if (phase === 'complete' || phase === 'failed')
      void this.notify?.researchFinished({
        userId: run.userId,
        chatId: run.chatId,
        messageId: run.id,
        ok: phase === 'complete',
      });
    this.runs.delete(run.id);
  }

  /** message_sources rows for the passages of the chat's PDFs and the stretches of its recordings the report cites, so they open in the reader or the player like any reply's. */
  private citedPdfRows(run: Run) {
    const offered: OfferedSource[] = run.record.sources.flatMap(
      (s): OfferedSource[] =>
        s.kind === 'pdf' && s.pdf_id && s.page
          ? [
              {
                label: s.label,
                kind: 'passage',
                pdfId: s.pdf_id,
                fileName: s.title,
                page: s.page,
                text: run.texts.get(s.label) ?? s.snippet,
                start: s.start,
                end: s.end,
                score: null,
                highlightId: null,
              },
            ]
          : s.kind === 'recording' && s.recording_id
            ? [
                {
                  label: s.label,
                  kind: 'passage',
                  pdfId: '',
                  recording: {
                    id: s.recording_id,
                    startMs: s.start_ms ?? 0,
                    endMs: s.end_ms ?? s.start_ms ?? 0,
                  },
                  fileName: s.title,
                  page: 0,
                  text: run.texts.get(s.label) ?? s.snippet,
                  start: null,
                  end: null,
                  score: null,
                  highlightId: null,
                },
              ]
            : [],
    );
    return citedRows(run.id, run.report, offered);
  }

  /** A model call whose text is gathered, under the call's time limit. */
  private async complete(
    route: ChatRoute,
    prompt: Prompt,
    signal: AbortSignal,
    meter: Meter,
  ): Promise<string> {
    let text = '';
    await this.callWithTimeout(
      route,
      prompt,
      (delta) => (text += delta),
      signal,
      meter,
    );
    return text;
  }

  private async callWithTimeout(
    route: ChatRoute,
    prompt: Prompt,
    onText: (delta: string) => void,
    signal: AbortSignal,
    meter: Meter,
  ) {
    const controller = new AbortController();
    const stop = () => controller.abort();
    signal.addEventListener('abort', stop, { once: true });
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      controller.abort();
    }, CALL_TIMEOUT_MS);
    try {
      await this.callModel(route, prompt, onText, controller.signal, meter);
    } catch (error) {
      if (late)
        throw new ChatFailure(
          'The model took too long to answer.',
          'timeout',
          true,
        );
      throw error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
    }
  }

  /** A run nobody is writing any more, marked interrupted: its findings kept, its unused messages given back. `force` skips the two-minute wait (the asker pressed Stop on a run no server has). */
  private async interruptIfStale(
    chatId: string,
    messageId: string,
    force: boolean,
  ) {
    if (this.runs.has(messageId)) return;
    const { row, record } = await this.load(chatId, messageId);
    if (record.phase !== 'running' && record.phase !== 'writing') return;
    const beat = Date.parse(record.beat_at);
    if (!force && Number.isFinite(beat) && this.now() - beat < STALE_MS) return;
    await this.interrupt(row, record);
  }

  /** Clears a run's held count, and says whether this call was the one that cleared it. `expected` is the hold as it was read, so a hold written since is left alone. */
  private async release(
    messageId: string,
    expected?: string | null,
  ): Promise<boolean> {
    try {
      const { count } = await this.prisma.message.updateMany({
        where: {
          id: messageId,
          research_counted: expected ?? { not: null },
        },
        data: { research_counted: null },
      });
      return count === 1;
    } catch (error) {
      this.logger.warn(
        `A research run's held count could not be released: ${(error as Error)?.message}`,
      );
      return false;
    }
  }

  private async interrupt(
    row: {
      id: string;
      chat_id: string;
      user_id: string | null;
      content: string;
      research_counted?: string | null;
    },
    record: ResearchRecord,
  ) {
    const researched = record.steps.filter(
      (step) => step.state === 'done',
    ).length;
    // What is given back is what the server held for this run (the message's `research_counted`), never what the message's text says was counted: the text can be written by its author, and by a model asked to repeat a block. Releasing the hold decides who gives back, so two requests finding the same stale run settle it once.
    const held = readHeld(row.research_counted);
    const counted = held
      ? {
          measure: held.measure,
          period: held.period.toISOString(),
          amount: held.amount,
          returned: Math.max(0, held.amount - researched),
        }
      : record.counted;
    const returned = counted?.returned ?? 0;
    if (
      held &&
      row.user_id &&
      (await this.release(row.id, row.research_counted)) &&
      returned > 0
    )
      await this.chat.plans
        .give({
          userId: row.user_id,
          measure: held.measure,
          period: held.period,
          amount: returned,
        })
        .catch(() => undefined);
    const report = record.phase === 'writing' ? researchText(row.content) : '';
    const next: ResearchRecord = {
      ...record,
      phase: 'interrupted',
      steps: record.steps.map((step) =>
        ENDED.has(record.phase) ||
        step.state === 'done' ||
        step.state === 'failed' ||
        step.state === 'skipped'
          ? step
          : { ...step, state: 'skipped', note: null },
      ),
      counted,
      ended_at: new Date(this.now()).toISOString(),
      note: 'Interrupted by a server restart.',
    };
    const text = keptMarkdown(report, next);
    await this.prisma.message.update({
      where: { id: row.id },
      data: { content: withResearch(text, next), status: 'stopped' },
    });
    if (row.user_id)
      void this.notify?.researchFinished({
        userId: row.user_id,
        chatId: row.chat_id,
        messageId: row.id,
        ok: false,
      });
    void this.live?.message(row.chat_id, row.id, 'message.updated');
  }

  /** At start-up: every run left running or writing by a server that is no longer writing it. */
  async sweep() {
    const since = new Date(this.now() - 7 * 24 * 3_600_000);
    // deleted: a run left running is ended and its count given back whether or not its message was deleted meanwhile.
    const rows = await this.prisma.message.findMany({
      where: {
        role: 'assistant',
        updated_at: { gte: since },
        content: { contains: '```research\n' },
      },
      select: {
        id: true,
        chat_id: true,
        user_id: true,
        content: true,
        research_counted: true,
      },
      take: 200,
    });
    for (const row of rows ?? []) {
      const record = readResearch(row.content);
      if (
        !record ||
        (record.phase !== 'running' && record.phase !== 'writing') ||
        this.runs.has(row.id)
      )
        continue;
      const beat = Date.parse(record.beat_at);
      if (Number.isFinite(beat) && this.now() - beat < STALE_MS) continue;
      await this.interrupt(row, record).catch(() => undefined);
    }
  }

  /** For tests: whether a run is in memory, and waiting for it to end. */
  running(messageId: string) {
    return this.runs.get(messageId) ?? null;
  }

  async settled(messageId: string, timeoutMs = 10_000) {
    const until = Date.now() + timeoutMs;
    while (this.runs.has(messageId) && Date.now() < until)
      await new Promise((done) => setTimeout(done, 5));
  }
}
