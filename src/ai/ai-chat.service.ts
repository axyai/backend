/**
 * The assistant's streamed chat, the server side of `POST /chats/:id/messages/stream`. Each request is routed (the person's own key first, then the platform's keys when Platform AI is on and the plan includes it, or the local test model outside production), the person's message is stored, the conversation is read from the database and trimmed to fit the model, and the answer streams back as events while the server stores it. Stopping the request (the browser closes the connection) aborts the call at the provider, and what arrived so far is stored marked stopped. Ported from TeXeR's ai-chat.service.ts; its file-editing tools are not part of Axya, but the provider loop is kept in one place so tools can be added to it later.
 */
import { decideSearch } from './web/search-decision';
import {
  imagesOf,
  loadImages,
  storeImages,
  type ChatImage,
} from './chat-images';
import { StorageService } from '../modules/storage/storage.service';
import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { NotificationTriggers } from '../notifications/notification-triggers.service';
import { ConfigService } from '@nestjs/config';
import OpenAI from 'openai';
import Anthropic from '@anthropic-ai/sdk';
import { PrismaService } from '../prisma/prisma.service';
import { PDFService } from '../modules/pdf/pdf.service';
import { AiUsageService, type KeySource } from './ai-usage.service';
import { AiKeysService, type Credentials } from './ai-keys.service';
import { PlatformAiService } from './platform-ai.service';
import { decideAccess, platformAvailable } from './ai-access';
import {
  LOCAL_PROVIDER,
  PLATFORM_PROVIDER,
  PROVIDERS,
  type ModelInfo,
  type ProviderId,
} from './ai-providers';
import { redactSecrets } from './ai-secrets';
import { guardedFetch } from './url-guard';
import { streamGemini, type GeminiContent } from './gemini';
import { ChatToolbox, describeCall, type ChatTool } from './tools/chat-tools';
import { withTools, type StoredToolCall } from './tools/tools-format';
import {
  LearnerModel,
  auditInput,
  auditSystem,
  parseAudit,
  extractorInput,
  extractorSystem,
  parseExtraction,
} from './learn/learner-model';
import {
  LEARN_SOURCE,
  LearnToolkit,
  learnTitle,
  roleFor,
} from './learn/learn-tools';
import { EmbeddingsService } from './embeddings/embeddings.service';
import {
  CHAT_PER_HOUR,
  CHAT_PER_MINUTE,
  type UserRateLimit,
} from './ai-limits';
import { modelName } from './model-name';
import {
  LOCAL_MODEL_ID,
  LOCAL_MODEL_NAME,
  LocalModelFailure,
  streamLocal,
} from './local-model';
import {
  quoteSources,
  retrieveSources,
  searchableChats,
  type QuoteInput,
} from './retrieval-store';
import {
  LINKED_FILE_RULES,
  memberProjectOf,
} from '../connections/source-retrieval';
import type { OfferedSource } from './retrieval';
import {
  SOURCES_INSTRUCTIONS,
  citedRows,
  quoteRows,
  sourceEntry,
  sourcesUserText,
  type SourceEventEntry,
} from './sources';
import { BASE_SYSTEM_PROMPT } from './ai.service';
import {
  ARTIFACT_INSTRUCTIONS,
  ARTIFACT_MIN_CONTEXT,
} from './artifact-instructions';
import {
  LEARNING_INSTRUCTIONS,
  LEARNING_INSTRUCTIONS_PLAIN,
} from './learning-instructions';
import { siteUrls } from '../common/site';
import { LIVE_MESSAGE } from '../common/access/trash';
import {
  PANELS_INSTRUCTIONS,
  attachPanels,
  panelsUserText,
  storedPanels,
  type AttachedPanel,
  type PanelInput,
} from './panel-context';
import {
  PlanLimitsService,
  type UsageTicket,
} from '../common/plan-limits.service';
import { fusionForModel } from './fusion/fusion-format';
import type { StreamFusion } from './fusion/fusion-request';
import {
  FOUND_INSTRUCTIONS,
  citedFound,
  foundEntry,
  foundUserText,
  labelFound,
  storedForModel,
  storedFound,
  withGrounding,
  type FoundSource,
  type SearchMode,
} from './web/grounding-format';
import type { Grounding, SearchEvent } from './web/grounding.service';
import { inertBlocks } from './stored-block';

/** When a provider does not say how much a model reads, plan for this much. */
const DEFAULT_CONTEXT = 32_000;
/** The default length of one answer when the person has not set one. */
const DEFAULT_OUTPUT = 8_192;
/** A provider that sends nothing for this long is given up on. */
const REQUEST_TIMEOUT_MS = 120_000;
/** At most this many of a chat's newest messages are read to build the conversation. */
const HISTORY_CAP = 1_000;

const AUTHOR = {
  select: { id: true, username: true, full_name: true, avatar_url: true },
} as const;

/** A rough token count: about 3.5 characters a token for prose and LaTeX. Only used to decide how much history fits. */
export const estimateTokens = (text: string) => Math.ceil(text.length / 3.5);

export interface ChatTurn {
  /** Images sent with this turn (only the question being answered carries them; chat-images.ts). */
  images?: ChatImage[];
  role: 'user' | 'assistant';
  content: string;
}

/** Which earlier turns fit in the model's context with the new question and the instructions, newest kept first. Returns the turns to send and how many were left out. */
export function fitHistory(
  history: ChatTurn[],
  budgetTokens: number,
): { turns: ChatTurn[]; dropped: number } {
  const kept: ChatTurn[] = [];
  let used = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    const cost = estimateTokens(history[i].content) + 8;
    if (used + cost > budgetTokens) break;
    used += cost;
    kept.unshift(history[i]);
  }
  // A conversation sent to a model starts with the person's turn.
  while (kept.length && kept[0].role !== 'user') kept.shift();
  return { turns: kept, dropped: history.length - kept.length };
}

/** Joins turns in a row from the same side (several people asking before a reply, or a reply that failed with nothing): Anthropic refuses two in a row, and the old route joined them the same way. */
export function mergeTurns(turns: ChatTurn[]): ChatTurn[] {
  const out: ChatTurn[] = [];
  for (const turn of turns) {
    const last = out[out.length - 1];
    if (last && last.role === turn.role)
      last.content = `${last.content}\n\n---\n\n${turn.content}`;
    else out.push({ ...turn });
  }
  return out;
}

/** Everything one answer needs: who pays, which model, and how it is called. */
export interface ChatRoute {
  source: KeySource;
  provider: ProviderId | typeof LOCAL_PROVIDER;
  model: string;
  modelName: string;
  credentials: Credentials | null;
  contextTokens: number | null;
  maxOutputTokens: number;
  temperature: number | null;
  systemNote: string | null;
  /** Whether the model can call tools, as its provider lists it: true, false, or null for not known. Tools are offered only when true. */
  tools?: boolean | null;
}

/** A stored message as the routes return it: the row with its author. */
export type StoredMessage = Record<string, unknown> & { id: string };

/** What the server streams while it answers, one server-sent event each. Field names are snake_case like the rest of Axya's API. */
export type ChatEvent =
  | {
      type: 'meta';
      user_message_id: string;
      regenerate_of: string | null;
      parent_message_id: string | null;
      provider: string;
      provider_name: string;
      model: string;
      model_name: string;
      source: KeySource;
    }
  | {
      type: 'sources';
      sources: (SourceEventEntry | ReturnType<typeof foundEntry>)[];
    }
  /** A grounded answer searching before it answers (web/grounding.service.ts). */
  | SearchEvent
  | { type: 'text'; delta: string }
  /** A tool call started (tools/chat-tools.ts): its name, its name for the reader, what it is doing, and its arguments. */
  | {
      type: 'tool';
      id: string;
      name: string;
      title: string;
      /** Where its answers come from, for the reader. */
      source: string;
      summary: string;
      args: Record<string, unknown>;
    }
  /** That call finished: whether it worked, one line on what it found, its structured answer, and how long it took. */
  | {
      type: 'tool_result';
      id: string;
      ok: boolean;
      summary: string;
      output: unknown;
      duration_ms: number;
      /** The call posed a question to the learner (learning mode): the reply ends here and waits for the answer. */
      pause?: boolean;
    }
  | {
      type: 'notice';
      code: 'trimmed';
      message: string;
      sent: number;
      total: number;
    }
  | {
      type: 'usage';
      input_tokens: number;
      output_tokens: number;
      requests: number;
      duration_ms: number;
      source: KeySource;
    }
  | { type: 'done'; assistant_message: StoredMessage }
  | {
      type: 'error';
      message: string;
      code: string;
      retryable: boolean;
      assistant_message: StoredMessage | null;
    };

export type Emit = (event: ChatEvent) => void;

/** The body of the streamed chat, as the controller's DTO hands it over. */
export interface StreamRequest {
  content?: string;
  model?: string;
  provider?: string;
  client_message_id?: string;
  regenerate_of?: string;
  quotes?: QuoteInput[];
  panels?: PanelInput[];
  /** Several models at once, then one fused answer (fusion/fusion.service.ts). */
  fusion?: StreamFusion;
  /** Search the scholarly indexes, the web, or both before answering (web/grounding.service.ts), or `auto`: decided per question (web/search-decision.ts). */
  search?: SearchMode | 'auto';
  /** Learning mode: the model teaches as a tutor (learning-instructions.ts). */
  learn?: boolean;
  /** Moves a learning chat to a phase: measuring a new subject, practice, or teaching (learn/learn-tools.ts). */
  learn_phase?: 'probe' | 'practice' | 'teach';
  /** Images with the question (chat-images.ts). */
  images?: { media_type: string; data: string }[];
}

/** A request that passed every check and whose question is stored: what `run` answers. */
export interface PreparedChat {
  userId: string;
  chatId: string;
  route: ChatRoute;
  /** The person's message being answered: the one just stored, or for a regeneration the question the old reply answered. */
  question: { id: string; content: string; created_at: Date };
  /** The `parent_message_id` the reply is stored with. */
  parentMessageId: string | null;
  regenerateOf: string | null;
  /** The month's message count taken for this question, given back when no model is called. */
  usage?: UsageTicket | null;
  /** What to search before answering, and what was found (web/grounding.service.ts); a fusion never searches. */
  search?: SearchMode | null;
  grounding?: Grounding | null;
  /** Learning mode (learning-instructions.ts). */
  learn?: boolean;
  /** The question's images, shown to the model with it (chat-images.ts). */
  images?: ChatImage[];
}

/** The tools one answer may call, and how a call is run (reported to the reader as it starts and ends). `maxRounds` bounds how many times the model may call tools before it must answer. */
export interface ToolKit {
  tools: ChatTool[];
  run: (call: {
    id: string;
    name: string;
    args: Record<string, unknown>;
  }) => Promise<{ text: string; isError: boolean; pause?: boolean }>;
  maxRounds: number;
  /** Learning mode's method tools (learn/learn-tools.ts), when the chat is in learning mode. */
  learn?: LearnToolkit;
  /** The method calls this answer made, tied to the reply once it is stored. */
  learnCalls?: string[];
}

/** The knowledge graph is audited for duplicates each time it passes another this many propositions. */
const AUDIT_EVERY = 25;

/** How long the background extraction of a learning turn may take. */
const EXTRACT_TIMEOUT_MS = 120_000;

/** How many rounds of tool calls one answer may make before the model is asked to answer with what it has. */
export const MAX_TOOL_ROUNDS = 6;

/** What one answer used, added up across its round trips. */
export interface Meter {
  requests: number;
  inputTokens: number;
  outputTokens: number;
}

/** The prompt for one answer, before it is shaped for a provider. */
export interface Prompt {
  system: string;
  messages: ChatTurn[];
}

/** What a question's prompts are made from, read once (`gatherContext`) and fitted to each model (`fitPrompt`). */
export interface PromptContext {
  offered: OfferedSource[];
  panels: AttachedPanel[];
  history: ChatTurn[];
  /** How many papers the passages come from. */
  papers: number;
  /** Web pages and index papers found by searching, labelled after the passages. */
  found: FoundSource[];
}

export class ChatFailure extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

const isAnthropicModel = (provider: string, model: string) =>
  provider === 'anthropic' || /^(anthropic\/)?claude/i.test(model);

/** What a method call is about, in one line for the reader: a question's or a problem's first words. */
function learnSummary(name: string, args: Record<string, unknown>): string {
  // A question's or a problem's own words are on its card, typeset, so its row does not repeat them.
  const text =
    name === 'ask' || name === 'problem'
      ? null
      : name === 'graph_search'
        ? args.query
        : name === 'assessment' || name === 'plan'
          ? args.goal
          : null;
  if (typeof text !== 'string') return '';
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > 90 ? `${line.slice(0, 89)}…` : line;
}

/** Learning mode with the method's tools: the role's method, then how it fits Axya's replies. */
function learnSystem(rolePrompt: string): string {
  return `${rolePrompt}\n\nIn Axya, the method's questions and problems are the ask and problem tools, which draw a card the learner answers in the chat: never write a quiz block for them. Walkthrough and derivation blocks still explain, as the answer artifacts describe.`;
}

/** A tool's answer as Gemini reads a function's response: its JSON when it is JSON, else the text. */
function jsonOrText(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

/** A tool call's arguments as the model wrote them (JSON text), or null when they are not a JSON object. */
function parseArgs(text: string): Record<string, unknown> | null {
  if (!text.trim()) return {};
  try {
    const value = JSON.parse(text) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

@Injectable()
export class AiChatService {
  private readonly logger = new Logger(AiChatService.name);
  /** Per-person limits on chat messages; replaced in tests so one spec's requests do not count against another's. */
  limits: UserRateLimit[] = [CHAT_PER_MINUTE, CHAT_PER_HOUR];
  private planLimits?: PlanLimitsService;
  /** The plan's monthly messages and premium models (common/plan-limits.service.ts); made from Prisma when none is set, replaced in tests. */
  get plans(): PlanLimitsService {
    return (this.planLimits ??= new PlanLimitsService(this.prisma));
  }
  set plans(value: PlanLimitsService) {
    this.planLimits = value;
  }
  /** Finds the sources for a question (retrieval-store.ts over the database); replaced in tests, which have no Postgres. */
  findSources: (input: {
    userId: string;
    chatId: string;
    question: string;
    quoted: Omit<OfferedSource, 'label'>[];
  }) => Promise<OfferedSource[]> = (input) =>
    retrieveSources(this.prisma, {
      ...input,
      // Ranked by meaning too when the operators set an embeddings provider (embeddings/embeddings.service.ts).
      meaning: this.embeddings?.meaningFor(input.userId) ?? null,
    });
  /** Searches and reads before answering when the question asks for it; installed by the web module (web/grounding.service.ts), absent in tests that do not need it. */
  ground?: (
    prepared: PreparedChat,
    emit: (event: SearchEvent) => void,
    signal: AbortSignal,
  ) => Promise<Grounding | null>;
  private toolboxValue?: ChatToolbox | null;
  /** The MCP servers' tools the model may call (tools/chat-tools.ts), from SHEAF_MCP_URL and the like; null when none is configured, so chats answer as before. Replaced in tests. */
  get toolbox(): ChatToolbox | null {
    if (this.toolboxValue === undefined)
      this.toolboxValue = ChatToolbox.fromEnv((key) =>
        this.config.get<string>(key),
      );
    return this.toolboxValue;
  }
  set toolbox(value: ChatToolbox | null) {
    this.toolboxValue = value;
  }
  /** The search the local test model's bracket words ask for; installed with `ground`. */
  bracketSearch?: (question: string) => SearchMode | null;
  /** Checks a question's quoted passages against the papers the person may search; replaced in tests. */
  checkQuotes: (
    userId: string,
    chatId: string,
    quotes: QuoteInput[],
  ) => Promise<Omit<OfferedSource, 'label'>[]> = async (
    userId,
    chatId,
    quotes,
  ) =>
    quoteSources(
      this.prisma,
      await searchableChats(this.prisma, userId, chatId),
      quotes,
      quotes.some((q) => q.source_file_id)
        ? await memberProjectOf(this.prisma, userId, chatId)
        : null,
    );
  /** Stores a question's attached panels (panel-context.ts) and reads them back for its prompt; replaced in tests. */
  attachPanels: (
    chatId: string,
    messageId: string,
    panels: PanelInput[],
  ) => Promise<number> = (chatId, messageId, panels) =>
    attachPanels(this.prisma, chatId, messageId, panels);
  loadPanels: (messageId: string) => Promise<AttachedPanel[]> = (messageId) =>
    storedPanels(this.prisma, messageId);

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly usage: AiUsageService,
    private readonly keys: AiKeysService,
    private readonly platform: PlatformAiService,
    private readonly pdfService: PDFService,
    /** Tells the chat's other people about the question (notifications/). */
    @Optional() private readonly notify?: NotificationTriggers,
    /** Ranks passages by meaning as well as by words when an embeddings provider is set. */
    @Optional() private readonly embeddings?: EmbeddingsService,
    /** Keeps a question's images (chat-images.ts); without it they reach the model and are not kept. */
    @Optional() private readonly storage?: StorageService,
  ) {}

  private get production(): boolean {
    return this.config.get<string>('NODE_ENV') === 'production';
  }

  /** Outside production the platform's keys are not spent unless AI_CHAT_LIVE_IN_DEV=true: the platform path answers from the local test model instead. */
  private get platformIsLocal(): boolean {
    return (
      !this.production &&
      this.config.get<string>('AI_CHAT_LIVE_IN_DEV') !== 'true'
    );
  }

  /** Whether the assistant comes with this person's plan on the platform's keys. */
  async planIncludesAssistant(userId: string): Promise<boolean> {
    return (await this.plans.allowance(userId)).limits.messages !== 0;
  }

  async preferences(userId: string) {
    const row = await this.prisma.aiPreference.findUnique({
      where: { user_id: userId },
    });
    return {
      provider: row?.provider ?? null,
      model: row?.model ?? null,
      temperature: row?.temperature ?? null,
      max_output_tokens: row?.max_output_tokens ?? null,
      system_note: row?.system_note ?? null,
    };
  }

  /** Saves what was sent; a field left out is kept, and null clears it. The shapes are checked by the DTO; this checks what depends on the server. */
  async savePreferences(
    userId: string,
    body: {
      provider?: string | null;
      model?: string | null;
      temperature?: number | null;
      max_output_tokens?: number | null;
      system_note?: string | null;
    },
  ) {
    const data: {
      provider?: string | null;
      model?: string | null;
      temperature?: number | null;
      max_output_tokens?: number | null;
      system_note?: string | null;
    } = {};
    if (body.provider !== undefined) {
      if (body.provider === LOCAL_PROVIDER && this.production)
        throw new BadRequestException(
          'The local test model is only available while developing.',
        );
      data.provider = body.provider;
    }
    if (body.model !== undefined) data.model = body.model || null;
    if (body.temperature !== undefined) data.temperature = body.temperature;
    if (body.max_output_tokens !== undefined)
      data.max_output_tokens = body.max_output_tokens;
    if (body.system_note !== undefined)
      data.system_note = body.system_note?.trim() || null;
    await this.prisma.aiPreference.upsert({
      where: { user_id: userId },
      create: { user_id: userId, ...data },
      update: data,
    });
    return this.preferences(userId);
  }

  /** What the chat and the settings page show before anyone types: whether the assistant can answer for this person, with what, and if not, why and what fixes it. */
  async statusFor(userId: string) {
    const [keys, platform, plan, prefs] = await Promise.all([
      this.keys.list(userId),
      this.platform.state(),
      this.planIncludesAssistant(userId),
      this.preferences(userId),
    ]);
    const canStore = this.keys.canStore;
    const keySet = new Set(canStore ? keys.map((k) => k.provider) : []);
    const decision = decideAccess({
      requested: null,
      preferred: prefs.provider,
      keys: keySet,
      platformEnabled: platform.enabled,
      platformConfigured: platform.configured,
      planIncludesAssistant: plan,
      production: this.production,
    });
    const platformOk = platformAvailable({
      platformEnabled: platform.enabled,
      platformConfigured: platform.configured,
      planIncludesAssistant: plan,
    });
    const actions: Array<'add_key' | 'upgrade' | 'use_local'> = [];
    if (!decision.ok) {
      if (canStore) actions.push('add_key');
      if (decision.upgrade) actions.push('upgrade');
      if (!this.production) actions.push('use_local');
    }
    return {
      available: decision.ok,
      provider: decision.ok ? decision.provider : null,
      source: decision.ok ? decision.source : null,
      reason: decision.ok ? null : decision.reason,
      upgrade: decision.ok ? false : decision.upgrade,
      actions,
      can_store_keys: canStore,
      keys_message: canStore
        ? null
        : 'This server cannot store API keys yet: an administrator must set AI_KEY_SECRET.',
      platform: {
        enabled: platform.enabled,
        configured: platform.configured,
        included: plan,
        available: platformOk,
        model: platformOk ? platform.model : null,
      },
      keys: canStore ? keys : [],
      preferences: prefs,
      local_model: !this.production,
    };
  }

  /** Counts one message against the person's limits, answering 429 with a plain message when one is used up. A fusion counts each of its model calls (`calls`). */
  takeLimits(userId: string, calls = 1): void {
    for (const limit of this.limits) {
      const r = limit.take(userId, Date.now(), calls);
      if (!r.ok)
        throw new HttpException(
          {
            message: `You have sent a lot of messages. Wait ${r.retryAfter} seconds, then try again.`,
            code: 'rate_limited',
            retry_after: r.retryAfter,
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
    }
  }

  private localRoute(systemNote: string | null): ChatRoute {
    return {
      source: 'local',
      provider: LOCAL_PROVIDER,
      model: LOCAL_MODEL_ID,
      modelName: LOCAL_MODEL_NAME,
      credentials: null,
      contextTokens: null,
      maxOutputTokens: DEFAULT_OUTPUT,
      temperature: null,
      systemNote,
    };
  }

  /** Decides who answers and with which model, before anything is stored or streamed, so a refusal is a normal HTTP error with a code the frontend turns into "Add an API key", "Upgrade", or "Use the local test model" (never a raw provider error). */
  async route(
    userId: string,
    requested: { provider?: string | null; model?: string | null },
  ): Promise<ChatRoute> {
    const [keySet, platform, plan, prefs] = await Promise.all([
      this.keys.keySet(userId),
      this.platform.state(),
      this.planIncludesAssistant(userId),
      this.preferences(userId),
    ]);
    const decision = decideAccess({
      requested: requested.provider ?? null,
      preferred: prefs.provider,
      keys: keySet,
      platformEnabled: platform.enabled,
      platformConfigured: platform.configured,
      planIncludesAssistant: plan,
      production: this.production,
    });
    if (!decision.ok) {
      throw new HttpException(
        {
          message: decision.upgrade
            ? 'Add your own API key in AI settings to use the assistant, or upgrade to a plan that includes it.'
            : 'Add your own API key in AI settings to use the assistant.',
          code: 'no_key',
          upgrade: decision.upgrade,
          can_store_keys: this.keys.canStore,
          local_model: !this.production,
        },
        HttpStatus.PAYMENT_REQUIRED,
      );
    }
    const { temperature } = prefs;
    const systemNote = prefs.system_note;
    if (decision.source === 'local') return this.localRoute(systemNote);
    if (decision.source === 'platform') {
      if (this.platformIsLocal) return this.localRoute(systemNote);
      const creds = this.platform.credentials()!;
      // The platform's premium model, asked for by name, is for plans with premium models; anything else on Axya's keys is the standard model.
      const premium = this.platform.premiumModel();
      if (
        requested.provider === PLATFORM_PROVIDER &&
        premium &&
        requested.model === premium
      ) {
        await this.plans.assertEntitled(userId, 'premium_models', {
          action: 'Upgrade to use them, or choose the standard model.',
        });
        creds.model = premium;
      }
      return {
        source: 'platform',
        provider: creds.provider,
        model: creds.model,
        modelName: modelName(creds.model),
        credentials: {
          provider: creds.provider,
          key: creds.key,
          baseUrl: creds.baseUrl,
          guarded: false,
          local: false,
        },
        contextTokens: null,
        maxOutputTokens: prefs.max_output_tokens ?? DEFAULT_OUTPUT,
        temperature,
        systemNote,
        tools: PROVIDERS[creds.provider as ProviderId]?.toolsByDefault ?? null,
      };
    }
    const provider = decision.provider;
    const credentials = await this.keys.credentials(userId, provider);
    if (!credentials)
      throw new HttpException(
        {
          message:
            'Your saved key cannot be read. Add it again in AI settings.',
          code: 'no_key',
          upgrade: false,
          can_store_keys: this.keys.canStore,
          local_model: !this.production,
        },
        HttpStatus.PAYMENT_REQUIRED,
      );
    // The model: the one asked for with this provider, else the account's default for this provider, else the provider's suggested model.
    let model =
      requested.provider === provider && requested.model
        ? requested.model
        : prefs.provider === provider && prefs.model
          ? prefs.model
          : null;
    let models: ModelInfo[] = [];
    try {
      models = await this.keys.modelsFor(userId, provider);
    } catch {
      // The list is a convenience; a model named explicitly can still be tried.
    }
    if (!model) model = models[0]?.id ?? null;
    if (!model)
      throw new HttpException(
        {
          message: `Choose a ${PROVIDERS[provider].name} model in AI settings.`,
          code: 'no_model',
        },
        HttpStatus.BAD_REQUEST,
      );
    const info = models.find((m) => m.id === model) ?? null;
    const ceiling = info?.maxOutputTokens ?? null;
    const wanted = prefs.max_output_tokens ?? DEFAULT_OUTPUT;
    return {
      source: 'own',
      provider,
      model,
      modelName: info?.name ?? modelName(model),
      credentials,
      contextTokens: info?.contextTokens ?? null,
      maxOutputTokens: ceiling ? Math.min(wanted, ceiling) : wanted,
      temperature,
      systemNote,
      tools: info?.tools ?? PROVIDERS[provider].toolsByDefault,
    };
  }

  /**
   * Everything before the stream starts, after the caller's write access to the chat was checked: who answers, the regeneration or duplicate checks, the person's limits, and storing their message. Every refusal here is an ordinary HTTP error and leaves nothing stored.
   */
  async prepare(
    userId: string,
    chatId: string,
    body: StreamRequest,
    /** A fusion's final model, already routed, and how many model calls it makes, each counted against the per-minute and per-hour limits. */
    fusion?: { route: ChatRoute; calls: number },
  ): Promise<PreparedChat> {
    const route =
      fusion?.route ??
      (await this.route(userId, {
        provider: body.provider,
        model: body.model,
      }));
    const calls = fusion?.calls ?? 1;

    if (body.regenerate_of) {
      const old = await this.prisma.message.findFirst({
        where: { id: body.regenerate_of, chat_id: chatId, ...LIVE_MESSAGE },
        select: {
          id: true,
          role: true,
          parent_message_id: true,
          created_at: true,
        },
      });
      if (!old || old.role !== 'assistant')
        throw new NotFoundException(
          'That reply does not exist in this chat, so it cannot be answered again.',
        );
      const question = old.parent_message_id
        ? await this.prisma.message.findFirst({
            where: {
              id: old.parent_message_id,
              chat_id: chatId,
              role: 'user',
              ...LIVE_MESSAGE,
            },
            select: { id: true, content: true, created_at: true },
          })
        : await this.prisma.message.findFirst({
            where: {
              chat_id: chatId,
              role: 'user',
              created_at: { lte: old.created_at },
              ...LIVE_MESSAGE,
            },
            orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
            select: { id: true, content: true, created_at: true },
          });
      if (!question)
        throw new BadRequestException(
          'There is no question before that reply to answer again.',
        );
      this.takeLimits(userId, calls);
      const usage = await this.plans.takeMessage(userId, route.source);
      return {
        userId,
        chatId,
        route,
        question,
        parentMessageId: old.parent_message_id,
        regenerateOf: old.id,
        usage,
        search: await this.searchFor(body, route, fusion, question.content),
        learn: await this.learnFor(chatId, body),
        // The question's images, read back from where they were kept, go to the model again.
        images: await loadImages(this.prisma, this.storage, question.id).catch(
          () => [],
        ),
      };
    }

    const content = body.content ?? '';
    if (!content.trim())
      throw new BadRequestException('Write a message to send.');
    if (body.client_message_id)
      await this.refuseDuplicate(chatId, body.client_message_id);
    this.takeLimits(userId, calls);
    const usage = await this.plans.takeMessage(userId, route.source);

    let stored: { id: string; content: string; created_at: Date };
    try {
      stored = await this.prisma.message.create({
        data: {
          chat_id: chatId,
          user_id: userId,
          role: 'user',
          content,
          client_message_id: body.client_message_id ?? null,
        },
        select: { id: true, content: true, created_at: true },
      });
    } catch (err) {
      await this.plans.give(usage);
      // Two copies of one retried request racing: the unique index lets one in, and the other is answered like any duplicate.
      if (
        (err as { code?: string }).code === 'P2002' &&
        body.client_message_id
      ) {
        await this.refuseDuplicate(chatId, body.client_message_id);
      }
      throw err;
    }
    await this.prisma.chat.update({
      where: { id: chatId },
      data: {
        last_active_at: new Date(),
        total_messages_count: { increment: 1 },
        user_messages_count: { increment: 1 },
      },
    });
    void this.notify?.messageSent({
      chatId,
      messageId: stored.id,
      actorId: userId,
      content,
    });
    // Passages quoted from the reader are stored with the question, checked against the papers the person may search; one that is not is dropped rather than refused.
    if (body.quotes?.length) {
      try {
        const quoted = await this.checkQuotes(
          userId,
          chatId,
          body.quotes.map((q) =>
            q.source_file_id
              ? {
                  source_file_id: q.source_file_id,
                  ...(q.line_start !== undefined
                    ? { line_start: q.line_start, line_end: q.line_end }
                    : { page: q.page }),
                  text: q.text,
                }
              : q.recording_id
                ? {
                    recording_id: q.recording_id,
                    start_ms: q.start_ms,
                    end_ms: q.end_ms,
                    text: q.text,
                  }
                : {
                    pdf_id: q.pdf_id,
                    page: q.page,
                    text: q.text,
                    ...(q.highlight_id ? { highlight_id: q.highlight_id } : {}),
                  },
          ),
        );
        if (quoted.length)
          await this.prisma.messageSource.createMany({
            data: quoteRows(stored.id, quoted),
          });
      } catch (err) {
        this.logger.error(
          `Could not store the quoted passages: ${(err as Error)?.message}`,
        );
      }
    }
    // Panels attached from beside the chat are stored with the question at their current version; one that is not in this chat is dropped rather than refused.
    if (body.panels?.length) {
      try {
        const attached = await this.attachPanels(
          chatId,
          stored.id,
          body.panels.map((p) => ({
            panel_id: p.panel_id,
            selection: p.selection ?? null,
          })),
        );
        if (attached) {
          await this.prisma.message.update({
            where: { id: stored.id },
            data: { has_panel_references: true },
          });
          await this.prisma.chat.update({
            where: { id: chatId },
            data: { panel_reference_messages_count: { increment: 1 } },
          });
        }
      } catch (err) {
        this.logger.error(
          `Could not store the attached panels: ${(err as Error)?.message}`,
        );
      }
    }
    // Images sent with the question are kept with it, so answering it again sends them again.
    const images = imagesOf(body.images);
    await storeImages(
      this.prisma,
      this.storage,
      { userId, chatId, messageId: stored.id },
      images,
    );
    return {
      userId,
      chatId,
      route,
      question: stored,
      parentMessageId: stored.id,
      regenerateOf: null,
      usage,
      search: await this.searchFor(body, route, fusion, content),
      learn: await this.learnFor(chatId, body),
      images,
    };
  }

  /** Whether a question is answered in learning mode: what the message says, kept on the chat so the next message on any device, or from anyone else in a shared chat, follows it; a message that does not say follows the chat. */
  private async learnFor(
    chatId: string,
    body: StreamRequest,
  ): Promise<boolean> {
    // A message that asks for a phase (practice, or back to teaching) moves the chat there, and turns learning mode on.
    if (body.learn_phase && body.learn !== false) {
      await this.prisma.chat.updateMany({
        where: { id: chatId },
        data: { learn: true, learn_phase: body.learn_phase },
      });
      return true;
    }
    if (typeof body.learn === 'boolean') {
      await this.prisma.chat.updateMany({
        where: { id: chatId, learn: !body.learn },
        data: { learn: body.learn },
      });
      return body.learn;
    }
    // trash: read after the route's assertChatAccess, which refuses a trashed chat.
    const chat = await this.prisma.chat.findUnique({
      where: { id: chatId },
      select: { learn: true },
    });
    return chat?.learn === true;
  }

  /** Whether the platform's own small models may be called (the administrator's switch, as for naming chats). */
  private async platformModelOn(): Promise<boolean> {
    const row = await this.prisma.platformSetting.findUnique({ where: { key: 'platform_ai' } });
    return (row?.value as { enabled?: unknown } | null)?.enabled === true;
  }

  /** What a question searches before it is answered: what the body asks for (`auto`: decided for this question, web/search-decision.ts), or the local test model's bracket words; never for a fusion. */
  private async searchFor(
    body: StreamRequest,
    route: ChatRoute,
    fusion: unknown,
    question: string,
  ): Promise<SearchMode | null> {
    if (fusion) return null;
    if (body.search === 'auto') {
      const bracket = route.source === 'local' ? (this.bracketSearch?.(question) ?? null) : null;
      return bracket ?? decideSearch(question, await this.platformModelOn());
    }
    if (body.search) return body.search;
    return route.source === 'local'
      ? (this.bracketSearch?.(question) ?? null)
      : null;
  }

  /** A retried request carries the id the browser gave its message the first time; when that message is already stored, nothing is stored again and nothing is asked of the model. */
  private async refuseDuplicate(chatId: string, clientMessageId: string) {
    // deleted: a message sent once is not sent again even when it has since been deleted (its id is still taken in the chat).
    const existing = await this.prisma.message.findFirst({
      where: { chat_id: chatId, client_message_id: clientMessageId },
      select: { id: true },
    });
    if (!existing) return;
    const reply = await this.prisma.message.findFirst({
      where: {
        chat_id: chatId,
        parent_message_id: existing.id,
        role: 'assistant',
        ...LIVE_MESSAGE,
      },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      select: { id: true },
    });
    throw new ConflictException({
      message:
        'This message was already sent. Reload the chat to see it and its answer.',
      code: 'duplicate',
      user_message_id: existing.id,
      assistant_message_id: reply?.id ?? null,
    });
  }

  /** The conversation before the question, oldest first, as the model is given it: people's messages and replies, one reply per question (the newest, when a question was answered again), and nothing empty. */
  private async history(prepared: PreparedChat): Promise<ChatTurn[]> {
    const rows = (
      await this.prisma.message.findMany({
        where: { chat_id: prepared.chatId, ...LIVE_MESSAGE },
        orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
        take: HISTORY_CAP,
        select: {
          id: true,
          role: true,
          content: true,
          parent_message_id: true,
          created_at: true,
        },
      })
    ).reverse();
    const at = rows.findIndex((r) => r.id === prepared.question.id);
    const before =
      at >= 0
        ? rows.slice(0, at)
        : rows.filter((r) => r.created_at < prepared.question.created_at);
    const newestReply = new Map<string, string>();
    for (const r of before)
      if (r.role === 'assistant' && r.parent_message_id)
        newestReply.set(r.parent_message_id, r.id);
    return before
      .filter(
        (r) =>
          (r.role === 'user' || r.role === 'assistant') &&
          r.content.trim() &&
          !(
            r.role === 'assistant' &&
            r.parent_message_id &&
            newestReply.get(r.parent_message_id) !== r.id
          ),
      )
      .map((r) => ({
        role: r.role as ChatTurn['role'],
        // A fused reply is read without its stored comparison and support marks.
        content:
          r.role === 'assistant'
            ? fusionForModel(storedForModel(r.content))
            : r.content,
      }));
  }

  /** The quotes stored with a question, as sources again (for its first answer and for every regeneration). */
  private async storedQuotes(
    questionId: string,
  ): Promise<Omit<OfferedSource, 'label'>[]> {
    const rows = await this.prisma.messageSource.findMany({
      where: {
        message_id: questionId,
        kind: 'quote',
        OR: [
          { pdf_id: { not: null } },
          { recording_id: { not: null } },
          { source_file_id: { not: null } },
        ],
      },
      orderBy: { position: 'asc' },
    });
    return (rows ?? []).map((r) => ({
      kind: 'quote' as const,
      pdfId: r.pdf_id ?? '',
      ...(r.recording_id
        ? {
            recording: {
              id: r.recording_id,
              startMs: r.start_ms ?? 0,
              endMs: r.end_ms ?? r.start_ms ?? 0,
            },
          }
        : {}),
      ...(r.source_file_id
        ? {
            file: {
              id: r.source_file_id,
              lineStart: r.line_start ?? 0,
              lineEnd: r.line_end ?? r.line_start ?? 0,
            },
            untrusted: true,
          }
        : {}),
      fileName: r.file_name,
      page: r.page ?? 0,
      text: r.snippet,
      start: r.start,
      end: r.end,
      score: null,
      highlightId: r.highlight_id,
    }));
  }

  /** The instructions, the passages retrieved for this question, and as much of the conversation as fits, with how much was left out. */
  private async buildPrompt(prepared: PreparedChat): Promise<{
    prompt: Prompt;
    sent: number;
    total: number;
    papers: number;
    offered: OfferedSource[];
    panels: AttachedPanel[];
    found: FoundSource[];
  }> {
    const context = await this.gatherContext(prepared);
    const fitted = this.fitPrompt(prepared, prepared.route, context);
    return {
      prompt: fitted.prompt,
      sent: fitted.sent,
      total: fitted.total,
      papers: context.papers,
      offered: context.offered,
      panels: context.panels,
      found: context.found,
    };
  }

  /** What a prompt is made from, read once per question: the attached panels, the passages found for it, and the conversation before it. A fusion reads it once and fits it to each of its models. */
  async gatherContext(prepared: PreparedChat): Promise<PromptContext> {
    const { question } = prepared;
    let offered: OfferedSource[] = [];
    let panels: AttachedPanel[] = [];
    try {
      panels = await this.loadPanels(question.id);
    } catch (e) {
      this.logger.error(
        `Reading the attached panels failed: ${(e as Error)?.message || String(e)}`,
      );
    }
    try {
      const quoted = await this.storedQuotes(question.id);
      offered = await this.findSources({
        userId: prepared.userId,
        chatId: prepared.chatId,
        question: question.content,
        quoted,
      });
    } catch (e) {
      this.logger.error(
        `Finding sources failed: ${(e as Error)?.message || String(e)}`,
      );
    }
    return {
      offered,
      panels,
      history: mergeTurns(await this.history(prepared)),
      papers: new Set(
        offered.map((s) => s.recording?.id ?? s.file?.id ?? s.pdfId),
      ).size,
      found: labelFound(prepared.grounding?.found ?? [], offered.length),
    };
  }

  /** The prompt for one model from what was gathered, trimmed to its context: the instructions, the passages, as much of the conversation as fits, and the question. `extra` is a fusion's: instructions for its drafts or its final model, the drafts after the question, and whether artifacts are asked for; they count against the model's context like the rest. `room` is what was left for the conversation (negative when even the question does not fit). */
  fitPrompt(
    prepared: PreparedChat,
    route: ChatRoute,
    gathered: PromptContext,
    extra: { system?: string; after?: string; artifacts?: boolean } = {},
  ): { prompt: Prompt; sent: number; total: number; room: number } {
    const { question } = prepared;
    const { offered, panels, history } = gathered;
    const found = gathered.found ?? [];
    const artifacts =
      extra.artifacts !== false &&
      (route.contextTokens ?? DEFAULT_CONTEXT) >= ARTIFACT_MIN_CONTEXT;
    const system = [
      BASE_SYSTEM_PROMPT,
      artifacts ? ARTIFACT_INSTRUCTIONS : null,
      prepared.learn
        ? artifacts
          ? LEARNING_INSTRUCTIONS
          : LEARNING_INSTRUCTIONS_PLAIN
        : null,
      offered.length ? SOURCES_INSTRUCTIONS : null,
      offered.some((s) => s.untrusted) ? LINKED_FILE_RULES : null,
      found.length ? FOUND_INSTRUCTIONS : null,
      panels.length ? PANELS_INSTRUCTIONS : null,
      extra.system ?? null,
      route.systemNote
        ? `The person's own note for you (follow it unless it conflicts with the rules above):\n${route.systemNote}`
        : null,
    ]
      .filter(Boolean)
      .join('\n\n');
    const papers = offered.length ? sourcesUserText(offered) : null;
    const searched = found.length ? foundUserText(found) : null;
    const desk = panels.length ? panelsUserText(panels) : null;
    // What is left of the context after the instructions, the passages, the question, and room for the answer.
    const context = route.contextTokens ?? DEFAULT_CONTEXT;
    const fixed =
      estimateTokens(system) +
      estimateTokens(papers ?? '') +
      estimateTokens(searched ?? '') +
      estimateTokens(desk ?? '') +
      estimateTokens(question.content) +
      estimateTokens(extra.after ?? '') +
      1_500 +
      Math.min(route.maxOutputTokens, Math.floor(context / 4));
    const fit = fitHistory(
      history,
      Math.max(0, Math.floor((context - fixed) * 0.6)),
    );
    const messages = mergeTurns([
      ...fit.turns,
      { role: 'user', content: question.content },
    ]);
    // The passages go with the question they were found for, so each question brings its own.
    if (papers || searched || desk || extra.after) {
      const last = messages.length - 1;
      const before = [desk, papers, searched]
        .filter(Boolean)
        .join('\n\n---\n\n');
      messages[last] = {
        role: 'user',
        content: `${before ? `${before}\n\n---\n\nQuestion: ` : ''}${messages[last].content}${extra.after ? `\n\n---\n\n${extra.after}` : ''}`,
      };
    }
    return {
      prompt: { system, messages },
      sent: fit.turns.length + 1,
      total: history.length + 1,
      room: context - fixed,
    };
  }

  /** Answers a prepared request, streaming events through `emit`, and stores the reply. Never throws: a failure is an `error` event. */
  async run(
    prepared: PreparedChat,
    emit: Emit,
    signal: AbortSignal,
  ): Promise<void> {
    const { route, userId } = prepared;
    const providerName =
      route.provider === LOCAL_PROVIDER
        ? 'Local'
        : PROVIDERS[route.provider].name;
    emit({
      type: 'meta',
      user_message_id: prepared.question.id,
      regenerate_of: prepared.regenerateOf,
      parent_message_id: prepared.parentMessageId,
      provider: route.provider,
      provider_name: providerName,
      model: route.model,
      model_name: route.modelName,
      source: route.source,
    });
    const meter: Meter = { requests: 0, inputTokens: 0, outputTokens: 0 };
    const started = Date.now();
    let text = '';
    let outcome: 'complete' | 'stopped' | 'failed' = 'complete';
    let failure: ChatFailure | null = null;
    let attempted = false;
    let offered: OfferedSource[] = [];
    let found: FoundSource[] = [];
    // The tool calls the answer made, stored with it so the reader can draw them again.
    const calls: StoredToolCall[] = [];
    let kit: ToolKit | null = null;
    try {
      // A grounded question searches and reads first (web/grounding.service.ts); what it finds goes in with the chat's own passages.
      if (prepared.search && this.ground && !prepared.grounding)
        prepared.grounding = await this.ground(prepared, emit, signal);
      const built = await this.buildPrompt(prepared);
      const { prompt, sent, total, papers } = built;
      offered = built.offered;
      found = built.found;
      // The sources offered, before any text, so the reader can draw each [Source n] as it arrives.
      emit({
        type: 'sources',
        sources: [...offered.map(sourceEntry), ...found.map(foundEntry)],
      });
      if (sent < total)
        emit({
          type: 'notice',
          code: 'trimmed',
          message: `This conversation is longer than ${route.modelName} can read at once, so it saw the last ${sent} of ${total} messages.`,
          sent,
          total,
        });
      // Text after a tool call starts a new paragraph, so what the model said before the call and after it do not run together.
      let afterTool = false;
      const onText = (delta: string) => {
        if (!delta || signal.aborted) return;
        if (afterTool && text && !/\s$/.test(text)) delta = `\n\n${delta}`;
        afterTool = false;
        text += delta;
        emit({ type: 'text', delta });
      };
      // The question's images go to the model with it, as the last turn's.
      const last = prompt.messages.at(-1);
      if (prepared.images?.length && last?.role === 'user')
        last.images = prepared.images;
      kit = await this.toolKit(prepared, route, emit, signal, (call) => {
        afterTool = true;
        calls.push(call);
      });
      // With the method's tools, the role's own method (the harness's prompt) replaces the quiz-block version of learning mode.
      if (kit?.learn)
        prompt.system = prompt.system
          .replace(LEARNING_INSTRUCTIONS, learnSystem(kit.learn.prompt))
          .replace(LEARNING_INSTRUCTIONS_PLAIN, learnSystem(kit.learn.prompt));
      if (
        kit &&
        this.toolbox &&
        kit.tools.some((tool) => tool.server !== 'learn')
      )
        prompt.system = `${prompt.system}\n\n${this.toolbox.instructions}`;
      attempted = true;
      if (route.source === 'local') {
        meter.requests = 1;
        await streamLocal(
          {
            question: prepared.question.content,
            historyCount: prompt.messages.length - 1,
            pdfCount: papers,
            sourceCount: offered.length,
            found: found.map((source) => ({
              label: source.label,
              kind: source.kind,
              title: source.title,
              site: source.site,
              text: source.text,
              flagged: source.flagged,
            })),
            notices: prepared.grounding?.notices ?? [],
            panels: built.panels.map((panel) => ({
              title: panel.title,
              kind: panel.kind,
              version: panel.versionNumber,
              selected: panel.selection !== null,
            })),
            learn: prepared.learn,
          },
          onText,
          signal,
        );
      } else {
        await this.streamModel(route, prompt, onText, signal, meter, kit);
      }
      if (signal.aborted) outcome = 'stopped';
      // A reply that only called tools (learning mode's questions, asked with no words around them) is an answer; only one with neither text nor calls is empty.
      else if (!text.trim() && calls.length === 0) {
        outcome = 'failed';
        failure = new ChatFailure(
          `${providerName} sent back an empty answer. Try again, or choose another model.`,
          'empty',
          true,
        );
      }
    } catch (err) {
      if (signal.aborted) outcome = 'stopped';
      else {
        outcome = 'failed';
        failure =
          err instanceof ChatFailure
            ? err
            : this.describe(err, providerName, route);
      }
    }

    // A question no model was asked about is not counted against the month.
    if (!attempted)
      await this.plans.give(prepared.usage).catch(() => undefined);
    const durationMs = Date.now() - started;
    let assistant: StoredMessage | null = null;
    if (text.trim() || calls.length > 0) {
      try {
        const grounding = prepared.grounding;
        assistant = await this.storeReply(
          prepared,
          withTools(
            grounding
              ? withGrounding(text, {
                  v: 1,
                  mode: grounding.mode,
                  queries: grounding.queries,
                  provider: grounding.provider,
                  development: grounding.development,
                  sources: citedFound(text, found).map(storedFound),
                  offered: found.length,
                  notices: grounding.notices,
                })
              : inertBlocks(text),
            calls,
          ),
          outcome,
          meter,
          offered,
          text,
        );
        if (kit?.learn && kit.learnCalls?.length)
          await kit.learn.attach(assistant.id, kit.learnCalls);
        // A finished learning reply is read into the person's knowledge graph, in the background.
        if (kit?.learn && outcome === 'complete')
          void this.extractLearning(prepared, assistant.id, text);
      } catch (err) {
        this.logger.error(
          `Could not store the assistant's reply: ${(err as Error)?.message}`,
        );
        if (outcome === 'complete') {
          outcome = 'failed';
          failure = new ChatFailure(
            'The answer could not be saved. Try again.',
            'store_failed',
            true,
          );
        }
      }
    }
    if (meter.requests > 0)
      await this.usage.record({
        userId,
        provider: route.provider,
        model: route.model,
        requests: meter.requests,
        inputTokens: meter.inputTokens,
        outputTokens: meter.outputTokens,
        durationMs,
        ok: outcome === 'complete',
        keySource: route.source,
      });

    if (outcome === 'complete' && assistant) {
      emit({
        type: 'usage',
        input_tokens: meter.inputTokens,
        output_tokens: meter.outputTokens,
        requests: meter.requests,
        duration_ms: durationMs,
        source: route.source,
      });
      emit({ type: 'done', assistant_message: assistant });
    } else if (outcome === 'failed' && failure) {
      emit({
        type: 'error',
        message: failure.message,
        code: failure.code,
        retryable: failure.retryable,
        assistant_message: assistant,
      });
    }
  }

  /** A question deleted while its reply was being written takes the reply with it, stamped with the same moment, so the thread never shows an answer to nothing and putting the question back brings the answer too. */
  private async followDeletedQuestion(
    replyId: string,
    questionId: string | null,
  ): Promise<void> {
    if (!questionId) return;
    try {
      const question = await this.prisma.message.findFirst({
        where: { id: questionId, deleted_at: { not: null } },
        select: { deleted_at: true, deleted_by: true },
      });
      if (!question) return;
      await this.prisma.message.updateMany({
        where: { id: replyId, ...LIVE_MESSAGE },
        data: {
          deleted_at: question.deleted_at,
          deleted_by: question.deleted_by,
        },
      });
    } catch (err) {
      this.logger.error(
        `Could not check whether a reply's question was deleted: ${(err as Error)?.name ?? 'error'}`,
      );
    }
  }

  /** Stores the reply under the person who asked (whose key or plan paid for it), as a child of the question, with how it ended. `citedFrom` is the text its [Source n] citations are read from, when that is not all of it (a fusion's answer, without its stored drafts). */
  async storeReply(
    prepared: PreparedChat,
    text: string,
    status: 'complete' | 'stopped' | 'failed',
    meter: Meter,
    offered: OfferedSource[] = [],
    citedFrom: string = text,
  ): Promise<StoredMessage> {
    const { route } = prepared;
    const counted = status === 'complete' && meter.requests > 0;
    const message = (await this.prisma.message.create({
      data: {
        chat_id: prepared.chatId,
        user_id: prepared.userId,
        role: 'assistant',
        content: text,
        parent_message_id: prepared.parentMessageId,
        model: route.model,
        provider: route.provider,
        status,
        prompt_tokens: counted ? meter.inputTokens : null,
        completion_tokens: counted ? meter.outputTokens : null,
        key_source: route.source,
      },
      include: { user: AUTHOR },
    })) as StoredMessage;
    await this.followDeletedQuestion(message.id, prepared.parentMessageId);
    // The sources the reply cited, read from its [Source n] labels; a failure here keeps the reply and drops only its sources.
    const cited = citedRows(message.id, citedFrom, offered);
    if (cited.length) {
      try {
        await this.prisma.messageSource.createMany({ data: cited });
      } catch (err) {
        this.logger.error(
          `Could not store the reply's sources: ${(err as Error)?.message}`,
        );
      }
    }
    message.sources = cited.map((row) => ({
      kind: row.kind,
      position: row.position,
      label: row.label,
      pdf_id: row.pdf_id,
      recording_id: row.recording_id,
      start_ms: row.start_ms,
      end_ms: row.end_ms,
      source_file_id: row.source_file_id,
      line_start: row.line_start,
      line_end: row.line_end,
      file_name: row.file_name,
      page: row.page,
      snippet: row.snippet,
      start: row.start,
      end: row.end,
      score: row.score,
      highlight_id: row.highlight_id,
    }));
    await this.prisma.chat.update({
      where: { id: prepared.chatId },
      data: {
        last_active_at: new Date(),
        total_messages_count: { increment: 1 },
        assistant_messages_count: { increment: 1 },
        prompt_tokens_used: { increment: meter.inputTokens },
        completion_tokens_used: { increment: meter.outputTokens },
        total_tokens_used: {
          increment: meter.inputTokens + meter.outputTokens,
        },
      },
    });
    return message;
  }

  /** The provider's answer, streaming its text through `onText`. The only place a provider is called; with a toolkit, the model may call tools, each call a further round trip, until it answers. */
  async streamModel(
    route: ChatRoute,
    prompt: Prompt,
    onText: (delta: string) => void,
    signal: AbortSignal,
    meter: Meter,
    kit: ToolKit | null = null,
  ): Promise<void> {
    const via = PROVIDERS[route.provider as ProviderId].route;
    if (via === 'anthropic')
      return this.streamAnthropic(route, prompt, onText, signal, meter, kit);
    if (via === 'gemini')
      return this.streamGeminiRoute(route, prompt, onText, signal, meter, kit);
    return this.streamOpenAI(route, prompt, onText, signal, meter, kit);
  }

  /** The tools this answer may call: only when a tool server is configured, the model is listed as able to call tools, and it is not the local test model. Each call is reported to the reader as it starts and as it ends. */
  private async toolKit(
    prepared: PreparedChat,
    route: ChatRoute,
    emit: Emit,
    signal: AbortSignal,
    onCalled: (call: StoredToolCall) => void,
  ): Promise<ToolKit | null> {
    // Tools are offered unless the model is known not to call them: an unknown one (most OpenAI-compatible servers do not say) is offered them, and the OpenAI route asks again without them when the server refuses (streamOpenAI).
    if (route.tools === false || route.source === 'local') return null;
    const toolbox = this.toolbox;
    const learn = prepared.learn
      ? await this.learnToolkit(prepared.chatId, prepared.userId)
      : null;
    const external = toolbox ? await toolbox.tools(signal).catch(() => []) : [];
    const tools: ChatTool[] = [
      ...(learn?.tools ?? []).map((tool) => ({
        ...tool,
        server: 'learn',
        remoteName: tool.name,
      })),
      ...external,
    ];
    if (!tools.length) return null;
    const learnCalls: string[] = [];
    return {
      tools,
      maxRounds: MAX_TOOL_ROUNDS,
      learn: learn ?? undefined,
      learnCalls,
      run: async ({ id, name, args }) => {
        const started = Date.now();
        // A method call of learning mode: kept with its full input; the reader sees only what the learner may.
        if (learn?.has(name)) {
          const title = learnTitle(name);
          const summary = learnSummary(name, args);
          const ran = await learn.run(id, name, args);
          learnCalls.push(id);
          const result = ran.ok
            ? ran.pause
              ? 'Waiting for your answer'
              : 'Done'
            : ran.text.split('\n')[0].slice(0, 160);
          const output = ran.pause ? null : ran.ok ? ran.visible : null;
          emit({
            type: 'tool',
            id,
            name,
            title,
            source: LEARN_SOURCE,
            summary,
            args: ran.visible,
          });
          emit({
            type: 'tool_result',
            id,
            ok: ran.ok,
            summary: result,
            output,
            duration_ms: Date.now() - started,
            ...(ran.pause ? { pause: true } : {}),
          });
          onCalled({
            id,
            name,
            title,
            source: LEARN_SOURCE,
            summary,
            args: ran.visible,
            ok: ran.ok,
            result,
            output,
            duration_ms: Date.now() - started,
            ...(ran.pause ? { pause: true } : {}),
          });
          return { text: ran.text, isError: !ran.ok, pause: ran.pause };
        }
        if (!toolbox)
          return { text: `There is no tool named ${name}.`, isError: true };
        const title = toolbox.titleOf(name);
        const source = toolbox.sourceOf(name);
        const summary = describeCall(name, args);
        emit({ type: 'tool', id, name, title, source, summary, args });
        const outcome = await toolbox.run(name, args, signal);
        emit({
          type: 'tool_result',
          id,
          ok: outcome.ok,
          summary: outcome.summary,
          output: outcome.output,
          duration_ms: Date.now() - started,
        });
        onCalled({
          id,
          name,
          title,
          source,
          summary,
          args,
          ok: outcome.ok,
          result: outcome.summary,
          output: outcome.output,
          duration_ms: Date.now() - started,
        });
        return { text: outcome.text, isError: !outcome.ok };
      },
    };
  }

  /** A learning chat's method tools, for the role its phase calls for. Replaced in tests. */
  learnToolkit = async (
    chatId: string,
    userId: string | null = null,
  ): Promise<LearnToolkit> => {
    // trash: read during an answer, after the route's assertChatAccess, which refuses a trashed chat.
    const chat = await this.prisma.chat.findUnique({
      where: { id: chatId },
      select: { learn_phase: true },
    });
    return new LearnToolkit(
      this.prisma,
      chatId,
      roleFor(chat?.learn_phase),
      userId,
    );
  };

  /** Judges the person's near-duplicate propositions on their model (the harness's audit prompt) and merges the ones that state the same claim (learn/learner-model.ts). Returns how many pairs were judged and how many merged. Its tokens are recorded with the person's usage. */
  auditKnowledge = async (
    userId: string,
    route: ChatRoute,
  ): Promise<{ judged: number; merged: number }> => {
    const model = new LearnerModel(this.prisma);
    const pairs = await model.candidates(userId);
    if (!pairs.length) return { judged: 0, merged: 0 };
    const meter: Meter = { requests: 0, inputTokens: 0, outputTokens: 0 };
    const started = Date.now();
    let out = '';
    let merged = 0;
    try {
      await this.streamModel(
        { ...route, maxOutputTokens: Math.max(route.maxOutputTokens, 4_096) },
        {
          system: auditSystem(),
          messages: [{ role: 'user', content: auditInput(pairs) }],
        },
        (delta) => (out += delta),
        AbortSignal.timeout(EXTRACT_TIMEOUT_MS),
        meter,
      );
      const merges = parseAudit(out);
      if (merges) {
        // Only the pairs it was shown: an id the audit invents changes nothing.
        const shown = new Set(
          pairs.flatMap((pair) => [
            `${pair.a} ${pair.b}`,
            `${pair.b} ${pair.a}`,
          ]),
        );
        merged = await model.merge(
          userId,
          merges.filter((m) => shown.has(`${m.keep} ${m.drop}`)),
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
            ok: true,
            keySource: route.source,
          })
          .catch(() => undefined);
    }
    return { judged: pairs.length, merged };
  };

  /** After a learning reply, the extractor reads the turn into the person's knowledge graph (learn/learner-model.ts), on the same model and key, in the background: it never delays or fails the reply. Its tokens are recorded with the person's usage like any call. Replaced in tests. */
  extractLearning = async (
    prepared: PreparedChat,
    messageId: string,
    reply: string,
  ): Promise<void> => {
    const model = new LearnerModel(this.prisma);
    const meter: Meter = { requests: 0, inputTokens: 0, outputTokens: 0 };
    const started = Date.now();
    let out = '';
    let ok = false;
    try {
      const known = await model.known(prepared.userId);
      await this.streamModel(
        // The extraction is a JSON object of up to eighty claims: it gets room for it, whatever the person's own answer length.
        {
          ...prepared.route,
          maxOutputTokens: Math.max(prepared.route.maxOutputTokens, 4_096),
        },
        {
          system: extractorSystem(),
          messages: [
            {
              role: 'user',
              content: extractorInput(
                known,
                prepared.question.content,
                storedForModel(reply),
              ),
            },
          ],
        },
        (delta) => (out += delta),
        AbortSignal.timeout(EXTRACT_TIMEOUT_MS),
        meter,
      );
      const found = parseExtraction(out);
      if (found) {
        const before = await model.count(prepared.userId);
        await model.apply(prepared.userId, found, {
          chatId: prepared.chatId,
          messageId,
        });
        ok = true;
        // Each time the graph passes another AUDIT_EVERY propositions, its near-duplicates are judged and merged, in the background too.
        const after = await model.count(prepared.userId);
        if (Math.floor(after / AUDIT_EVERY) > Math.floor(before / AUDIT_EVERY))
          void this.auditKnowledge(prepared.userId, prepared.route).catch(
            () => undefined,
          );
      } else this.logger.warn('The extractor did not return an extraction.');
    } catch (err) {
      this.logger.warn(
        `Could not extract the learning turn: ${(err as Error)?.message}`,
      );
    }
    if (meter.requests > 0)
      await this.usage
        .record({
          userId: prepared.userId,
          provider: prepared.route.provider,
          model: prepared.route.model,
          requests: meter.requests,
          inputTokens: meter.inputTokens,
          outputTokens: meter.outputTokens,
          durationMs: Date.now() - started,
          ok,
          keySource: prepared.route.source,
        })
        .catch(() => undefined);
  };

  /** Replaced in tests, which fake Gemini's HTTP layer; the global fetch otherwise. */
  geminiFetch: typeof fetch = (...args: Parameters<typeof fetch>) =>
    fetch(...args);

  private async streamGeminiRoute(
    route: ChatRoute,
    prompt: Prompt,
    onText: (delta: string) => void,
    signal: AbortSignal,
    meter: Meter,
    kit: ToolKit | null = null,
  ): Promise<void> {
    const extra: GeminiContent[] = [];
    const tools = kit?.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
    }));
    for (let round = 0; ; round++) {
      // The last allowed round keeps the declarations (the history holds calls to them) but may not call them.
      const mayCall = Boolean(tools) && round < (kit?.maxRounds ?? 0);
      meter.requests += 1;
      const { usage, blocked, parts, calls } = await streamGemini(
        {
          key: route.credentials!.key,
          baseUrl: route.credentials!.baseUrl,
          model: route.model,
          system: prompt.system,
          messages: prompt.messages,
          maxOutputTokens: route.maxOutputTokens,
          temperature: route.temperature,
          ...(tools ? { tools, toolMode: mayCall ? 'AUTO' : 'NONE' } : {}),
          extra,
        },
        onText,
        { signal, idleMs: REQUEST_TIMEOUT_MS, fetch: this.geminiFetch },
      );
      meter.inputTokens += usage.inputTokens;
      meter.outputTokens += usage.outputTokens;
      if (blocked)
        throw new ChatFailure(
          'The model declined to answer this request.',
          'refusal',
          false,
        );
      if (!kit || !mayCall || !calls.length || signal.aborted) return;
      // The model's parts go back exactly as they came, with any thought signature on them, then one answer per call.
      extra.push({ role: 'model', parts });
      const answers: GeminiContent['parts'] = [];
      let paused = false;
      for (const call of calls) {
        // Gemini often names no call; the id must still be unique across the chat, since a learning call is kept under it.
        const id = call.id ?? `gemini_${randomUUID()}`;
        const result = await kit.run({ id, name: call.name, args: call.args });
        paused ||= result.pause === true;
        answers.push({
          functionResponse: {
            name: call.name,
            ...(call.id ? { id: call.id } : {}),
            response: result.isError
              ? { error: result.text }
              : { output: jsonOrText(result.text) },
          },
        });
      }
      extra.push({ role: 'user', parts: answers });
      // A question was posed to the learner: the reply ends here, and their answer arrives as the next message.
      if (paused) return;
    }
  }

  private openaiClient(route: ChatRoute): OpenAI {
    const c = route.credentials!;
    return new OpenAI({
      apiKey: c.key,
      baseURL: c.baseUrl,
      timeout: REQUEST_TIMEOUT_MS,
      maxRetries: 1,
      ...(c.guarded ? { fetch: guardedFetch(c.local) } : {}),
      defaultHeaders:
        route.provider === 'openrouter'
          ? { 'HTTP-Referer': siteUrls().frontend, 'X-Title': 'Axya' }
          : undefined,
    });
  }

  private async streamOpenAI(
    route: ChatRoute,
    prompt: Prompt,
    onText: (delta: string) => void,
    signal: AbortSignal,
    meter: Meter,
    kit: ToolKit | null = null,
  ): Promise<void> {
    const client = this.openaiClient(route);
    const spec = PROVIDERS[route.provider as ProviderId];
    const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
      { role: 'system', content: prompt.system },
      ...prompt.messages.map(
        (t): OpenAI.Chat.Completions.ChatCompletionMessageParam =>
          t.images?.length && t.role === 'user'
            ? {
                role: 'user',
                content: [
                  ...t.images.map((image) => ({
                    type: 'image_url' as const,
                    image_url: {
                      url: `data:${image.mediaType};base64,${image.data}`,
                    },
                  })),
                  { type: 'text' as const, text: t.content },
                ],
              }
            : { role: t.role, content: t.content },
      ),
    ];
    let tools: OpenAI.Chat.Completions.ChatCompletionTool[] | undefined =
      kit?.tools.map((tool) => ({
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.inputSchema,
        },
      }));
    let usageOption =
      route.provider !== 'mistral' && route.provider !== 'compatible';
    const withTemperature =
      route.temperature !== null &&
      !isAnthropicModel(route.provider, route.model);
    for (let round = 0; ; round++) {
      // The last allowed round may still see the tools (the history holds calls to them) but must answer.
      const mayCall = Boolean(tools) && round < (kit?.maxRounds ?? 0);
      let stream: AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk> | null =
        null;
      for (let attempt = 0; attempt < 3 && !stream; attempt++) {
        const params: OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming =
          {
            model: route.model,
            messages,
            stream: true,
            ...(usageOption ? { stream_options: { include_usage: true } } : {}),
            ...(withTemperature ? { temperature: route.temperature! } : {}),
            ...(spec.maxCompletionTokens
              ? { max_completion_tokens: route.maxOutputTokens }
              : { max_tokens: route.maxOutputTokens }),
            ...(tools ? { tools, tool_choice: mayCall ? 'auto' : 'none' } : {}),
          };
        try {
          stream = await client.chat.completions.create(params, { signal });
        } catch (err) {
          // A server that refuses the usage option is asked again without it, once.
          const status = (err as { status?: number }).status;
          const message = String((err as { message?: string }).message ?? '');
          if (
            status === 400 &&
            usageOption &&
            /stream_options|include_usage/i.test(message)
          ) {
            usageOption = false;
            continue;
          }
          // A model or server that does not take tools (its listing did not say) is asked again without them, once, and answers as a plain chat.
          if (
            (status === 400 || status === 422) &&
            tools &&
            /tool|function/i.test(message)
          ) {
            tools = undefined;
            continue;
          }
          throw err;
        }
      }
      if (!stream) return;
      meter.requests += 1;
      let said = '';
      const calls = new Map<
        number,
        { id: string; name: string; args: string }
      >();
      for await (const chunk of stream) {
        if (chunk.usage) {
          meter.inputTokens += chunk.usage.prompt_tokens ?? 0;
          meter.outputTokens += chunk.usage.completion_tokens ?? 0;
        }
        const delta = chunk.choices?.[0]?.delta;
        if (typeof delta?.content === 'string' && delta.content) {
          said += delta.content;
          onText(delta.content);
        }
        // A call arrives in pieces: its id and name first, its arguments as JSON text over several chunks, all under one index.
        for (const piece of delta?.tool_calls ?? []) {
          const entry = calls.get(piece.index) ?? {
            id: '',
            name: '',
            args: '',
          };
          if (piece.id) entry.id = piece.id;
          if (piece.function?.name) entry.name += piece.function.name;
          if (piece.function?.arguments) entry.args += piece.function.arguments;
          calls.set(piece.index, entry);
        }
      }
      // Without tools (none offered, or dropped when the server refused them) no call is run, whatever the model wrote.
      if (!kit || !mayCall || !tools || !calls.size || signal.aborted) return;
      const made = [...calls.entries()]
        .sort(([a], [b]) => a - b)
        .map(([, call]) => ({
          ...call,
          id: call.id || `call_${randomUUID()}`,
        }));
      messages.push({
        role: 'assistant',
        content: said || null,
        tool_calls: made.map((call) => ({
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: call.args || '{}' },
        })),
      });
      let paused = false;
      for (const call of made) {
        const args = parseArgs(call.args);
        const result: { text: string; isError: boolean; pause?: boolean } = args
          ? await kit.run({ id: call.id, name: call.name, args })
          : {
              text: 'The arguments were not valid JSON; call the tool again with a JSON object.',
              isError: true,
            };
        paused ||= result.pause === true;
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content: result.text,
        });
      }
      // A question was posed to the learner: the reply ends here, and their answer arrives as the next message.
      if (paused) return;
    }
  }

  private async streamAnthropic(
    route: ChatRoute,
    prompt: Prompt,
    onText: (delta: string) => void,
    signal: AbortSignal,
    meter: Meter,
    kit: ToolKit | null = null,
  ): Promise<void> {
    const client = new Anthropic({
      apiKey: route.credentials!.key,
      baseURL: route.credentials!.baseUrl,
      timeout: REQUEST_TIMEOUT_MS,
      maxRetries: 1,
    });
    const messages: Anthropic.MessageParam[] = prompt.messages.map((t) =>
      t.images?.length && t.role === 'user'
        ? {
            role: 'user',
            content: [
              ...t.images.map((image): Anthropic.ImageBlockParam => ({
                type: 'image',
                source: {
                  type: 'base64',
                  media_type: image.mediaType,
                  data: image.data,
                },
              })),
              { type: 'text', text: t.content },
            ],
          }
        : { role: t.role, content: t.content },
    );
    const tools: Anthropic.Tool[] | undefined = kit?.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.inputSchema as Anthropic.Tool.InputSchema,
    }));
    for (let round = 0; ; round++) {
      // The last allowed round keeps the tools (the history holds calls to them) but may not call them.
      const mayCall = Boolean(tools) && round < (kit?.maxRounds ?? 0);
      // No temperature: current Claude models refuse sampling settings.
      const stream = client.messages.stream(
        {
          model: route.model,
          max_tokens: route.maxOutputTokens,
          system: prompt.system,
          messages,
          ...(tools
            ? {
                tools,
                tool_choice: mayCall ? { type: 'auto' } : { type: 'none' },
              }
            : {}),
        },
        { signal },
      );
      meter.requests += 1;
      for await (const event of stream) {
        if (
          event.type === 'content_block_delta' &&
          event.delta.type === 'text_delta' &&
          event.delta.text
        )
          onText(event.delta.text);
      }
      const message = await stream.finalMessage();
      meter.inputTokens += message.usage?.input_tokens ?? 0;
      meter.outputTokens += message.usage?.output_tokens ?? 0;
      if (message.stop_reason === 'refusal')
        throw new ChatFailure(
          'The model declined to answer this request.',
          'refusal',
          false,
        );
      if (
        !kit ||
        !mayCall ||
        message.stop_reason !== 'tool_use' ||
        signal.aborted
      )
        return;
      const uses = message.content.filter(
        (block): block is Anthropic.ToolUseBlock => block.type === 'tool_use',
      );
      if (!uses.length) return;
      messages.push({ role: 'assistant', content: message.content });
      const results: Anthropic.ToolResultBlockParam[] = [];
      let paused = false;
      for (const use of uses) {
        const result = await kit.run({
          id: use.id,
          name: use.name,
          args: (use.input ?? {}) as Record<string, unknown>,
        });
        paused ||= result.pause === true;
        results.push({
          type: 'tool_result',
          tool_use_id: use.id,
          content: result.text,
          ...(result.isError ? { is_error: true } : {}),
        });
      }
      messages.push({ role: 'user', content: results });
      // A question was posed to the learner: the reply ends here, and their answer arrives as the next message.
      if (paused) return;
    }
  }

  /** A provider's failure as one sentence the person can act on. Never the key, and never the provider's own words: its answer is read only to tell a context overflow from other refusals. */
  describe(err: unknown, name: string, route: ChatRoute): ChatFailure {
    if (err instanceof LocalModelFailure)
      return new ChatFailure(err.message, err.code, true);
    const e = err as {
      status?: number;
      name?: string;
      message?: string;
      code?: string;
      cause?: { code?: string };
      error?: { error?: { message?: string }; message?: string };
    };
    const status = e?.status;
    const key = route.credentials?.key;
    const reason = String(
      e?.error?.error?.message ?? e?.error?.message ?? e?.message ?? '',
    );
    const own = route.source === 'own';
    if (status === 401 || status === 403)
      return new ChatFailure(
        own
          ? `${name} refused your key. Check it in AI settings, or add a new one.`
          : `${name} refused the platform's key. Try again later.`,
        'key_refused',
        false,
      );
    if (status === 402)
      return new ChatFailure(
        `${name} says the account behind ${own ? 'your key' : 'this key'} is out of credit.`,
        'quota',
        false,
      );
    if (status === 429)
      return new ChatFailure(
        `${name} is limiting requests${own ? ' for your key' : ''} (rate limit or quota). Wait a moment, then try again.`,
        'rate_limited',
        true,
      );
    if (status === 404)
      return new ChatFailure(
        `${name} does not offer ${route.modelName} to this key. Choose another model.`,
        'model',
        false,
      );
    if (status === 400 || status === 413 || status === 422) {
      if (
        /context|too long|maximum.*tokens|token limit|prompt is too long/i.test(
          reason,
        )
      )
        return new ChatFailure(
          'This conversation is too long for the model. Start a new chat, or choose a model with a larger context.',
          'context',
          false,
        );
      return new ChatFailure(
        `${name} refused the request. Check the model and settings in AI settings.`,
        'refused',
        false,
      );
    }
    if (status === 529 || (status && status >= 500))
      return new ChatFailure(
        `${name} is having problems right now. Try again in a moment.`,
        'provider_down',
        true,
      );
    if (e?.code === 'EADDRBLOCKED' || e?.cause?.code === 'EADDRBLOCKED')
      return new ChatFailure(
        'That base URL points at a private or reserved network address, which the server does not call.',
        'blocked',
        false,
      );
    if (e?.name === 'APIConnectionTimeoutError' || e?.name === 'TimeoutError')
      return new ChatFailure(
        `${name} took too long to answer. Try again.`,
        'timeout',
        true,
      );
    const detail = `${e?.message ?? ''} ${e?.cause?.code ?? ''}`;
    if (
      /terminated|premature|ECONNRESET|other side closed|socket hang up|aborted/i.test(
        detail,
      )
    )
      return new ChatFailure(
        `The connection to ${name} dropped in the middle of the answer.`,
        'interrupted',
        true,
      );
    if (
      e?.name === 'APIConnectionError' ||
      /fetch failed|ECONNREFUSED|ENOTFOUND|socket|network/i.test(detail)
    )
      return new ChatFailure(
        `Could not reach ${name}. Try again in a moment.`,
        'unreachable',
        true,
      );
    this.logger.warn(
      `Assistant request to ${name} failed: ${redactSecrets(String(e?.message ?? err), key)}`,
    );
    return new ChatFailure(
      `Something went wrong while ${name} was answering. Try again.`,
      'unknown',
      true,
    );
  }
}
