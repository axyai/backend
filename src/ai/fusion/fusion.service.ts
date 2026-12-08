/**
 * Fusion: one question answered by several models at once, then fused into one answer that says where they agreed and where they did not. Each drafting model gets the same context a single model would (the conversation trimmed to its own context, the passages found once for the question, the attached panels) and is asked to number its claims; they run in parallel, each with its own time limits, and one that fails, refuses, or is slow is left out and named. With two or more drafts the final model reads them, labelled by model and never told which to prefer, and marks each claim with the drafts that support it; those marks are checked here against the claims it was actually given. With one draft, that draft is the answer and says so.
 *
 * Counting: one question is one message against the month (as a single model's); every model call counts against the per-minute and per-hour limits and gets its own usage row, so the usage pages add up. The answer is one ordinary assistant message, written by the final model (its `model` and `provider`), whose tokens are every call's together; what drafted and how the marks checked out is stored in the message itself (fusion-format.ts).
 */
import {
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { NotificationTriggers } from '../../notifications/notification-triggers.service';
import { ConfigService } from '@nestjs/config';
import {
  AiChatService,
  ChatFailure,
  type ChatEvent,
  type ChatRoute,
  type Meter,
  type PreparedChat,
  type PromptContext,
  type StoredMessage,
  type StreamRequest,
} from '../ai-chat.service';
import { AiKeysService } from '../ai-keys.service';
import { AiUsageService, type KeySource } from '../ai-usage.service';
import {
  PlatformAiService,
  PLATFORM_DEFAULT_MODELS,
  PLATFORM_PREMIUM_MODELS,
} from '../platform-ai.service';
import { platformAvailable } from '../ai-access';
import {
  LOCAL_PROVIDER,
  PROVIDERS,
  isChatModel,
  type ModelInfo,
  type ProviderId,
} from '../ai-providers';
import { modelName } from '../model-name';
import { sourceEntry } from '../sources';
import { listPlans, plansWith } from '../../common/plan-limits';
import {
  DRAFT_INSTRUCTIONS,
  FINAL_INSTRUCTIONS,
  checkSupport,
  draftsText,
  fitDrafts,
  parseClaims,
  withFusion,
  type Claim,
  type DraftLabel,
  type DraftStatus,
  type FusionMode,
  type FusionRecord,
  type StoredDraft,
} from './fusion-format';
import {
  LOCAL_DRAFT_TIMEOUT_MS,
  LOCAL_PERSONAS,
  LOCAL_WRITER,
  localDraft,
  localDraftFault,
  localFusedAnswer,
  streamScripted,
} from './fusion-local';
import {
  checkLineup,
  defaultLineup,
  labelOf,
  listWords,
  sourceOf,
  type FusionCandidate,
  type FusionLineup,
} from './fusion-models';
import { cleanFusion } from './fusion-request';

/** The plan entitlement Fusion needs: the one place the server decides who may fuse. */
export const FUSION_ENTITLEMENT = 'fusion_models' as const;

const DEFAULT_OUTPUT = 8_192;
/** A draft is an intermediate answer: kept shorter than a reply, so the final model can read every draft. */
const DRAFT_MAX_TOKENS = 4_096;
/** A drafting model that has not finished after this long, or sent nothing for the second, is left out as slow. */
const DRAFT_TIMEOUT_MS = 120_000;
const DRAFT_IDLE_MS = 45_000;
/** Models of one provider offered in the lineup's picker. */
const MODELS_PER_PROVIDER = 8;

/** One drafter as the stream announces it. */
interface DraftAnnounce {
  label: DraftLabel;
  provider: string;
  provider_name: string;
  model: string;
  model_name: string;
  status: 'running' | 'left_out';
  note: string | null;
}

/** The events a fusion adds to the stream, between `sources` and the fused answer's `text`. */
export type FusionEvent =
  | {
      type: 'fusion';
      source: KeySource;
      drafts: DraftAnnounce[];
      writer: {
        provider: string;
        provider_name: string;
        model: string;
        model_name: string;
      };
      calls: number;
    }
  | { type: 'draft'; label: DraftLabel; delta: string }
  | {
      type: 'draft_end';
      label: DraftLabel;
      status: DraftStatus;
      message: string | null;
      claims: number;
      input_tokens: number;
      output_tokens: number;
      duration_ms: number;
    }
  | {
      type: 'fusing';
      mode: 'fused' | 'single';
      drafts: DraftLabel[];
      message: string | null;
      trimmed: boolean;
      writer: {
        provider: string;
        provider_name: string;
        model: string;
        model_name: string;
      };
    };

export type FusionEmit = (event: ChatEvent | FusionEvent) => void;

export interface FusionPlan {
  source: KeySource;
  drafters: { label: DraftLabel; route: ChatRoute }[];
  writer: ChatRoute;
}

export type PreparedFusion = PreparedChat & { fusion: FusionPlan };

/** What GET /ai/fusion answers: whether this person can fuse, why not, with which models, the lineup it starts with, and how many calls a fusion makes. */
export interface FusionOptions {
  /** The plan includes Fusion. */
  entitled: boolean;
  /** Entitled, and models can answer. */
  available: boolean;
  /** Why not: the plan, or (on one's own keys) fewer than two providers with a working key, or nothing can answer at all. */
  reason: 'plan' | 'keys' | 'none' | null;
  message: string | null;
  /** The plans that include Fusion, as words ("Ultra"). */
  plans: string;
  source: KeySource | null;
  candidates: FusionCandidate[];
  lineup: FusionLineup | null;
  /** Model calls the default lineup makes for one question: each drafter, then the final model. */
  calls: number;
  min_drafts: number;
  max_drafts: number;
}

interface Lane {
  label: DraftLabel;
  route: ChatRoute;
  providerName: string;
  prompt: ReturnType<AiChatService['fitPrompt']>['prompt'] | null;
  note: string | null;
  status: DraftStatus | 'running';
  text: string;
  claims: Claim[];
  meter: Meter;
  /** Claims the final model was given. */
  offered: number;
  start: number;
  end: number;
}

const providerNameOf = (route: ChatRoute) =>
  route.provider === LOCAL_PROVIDER
    ? 'Local'
    : route.source === 'platform'
      ? 'Axya'
      : (PROVIDERS[route.provider]?.name ?? route.provider);

/** "1 second", "120 seconds". */
const seconds = (ms: number) => {
  const n = Math.max(1, Math.round(ms / 1000));
  return `${n} ${n === 1 ? 'second' : 'seconds'}`;
};

/** The local test model's drafting personas, then the local test model itself, which writes the fused answer by default. */
const localCandidates = (): FusionCandidate[] => [
  ...LOCAL_PERSONAS.map((persona) => ({
    provider: LOCAL_PROVIDER,
    provider_name: 'Local',
    model: persona.id,
    name: persona.name,
    context_tokens: null,
    maker: LOCAL_PROVIDER,
    suggested: null,
  })),
  {
    provider: LOCAL_PROVIDER,
    provider_name: 'Local',
    model: LOCAL_WRITER.id,
    name: LOCAL_WRITER.name,
    context_tokens: null,
    maker: LOCAL_PROVIDER,
    suggested: null,
    writes_only: true,
  },
];

@Injectable()
export class FusionService {
  private readonly logger = new Logger(FusionService.name);
  /** How long a draft may take, and go quiet; replaced in tests. */
  draftTimeoutMs: number;
  draftIdleMs: number;
  localTimeoutMs = LOCAL_DRAFT_TIMEOUT_MS;
  /** Calls one model; replaced in tests so no provider is ever called. */
  callModel: AiChatService['streamModel'];
  /** The models this person can fuse with, by source; replaced in tests. */
  candidatesFor: (userId: string) => Promise<{
    source: KeySource | null;
    candidates: FusionCandidate[];
    reason: 'keys' | 'none' | null;
    message: string | null;
  }>;

  constructor(
    private readonly config: ConfigService,
    private readonly chat: AiChatService,
    private readonly keys: AiKeysService,
    private readonly platform: PlatformAiService,
    private readonly usage: AiUsageService,
    /** Tells the person a fusion finished while they were in another chat (notifications/). */
    @Optional() private readonly notify?: NotificationTriggers,
  ) {
    const number = (name: string, fallback: number) => {
      const value = Number(this.config.get<string>(name));
      return Number.isFinite(value) && value > 0 ? value : fallback;
    };
    this.draftTimeoutMs = number('FUSION_DRAFT_TIMEOUT_MS', DRAFT_TIMEOUT_MS);
    this.draftIdleMs = number('FUSION_DRAFT_IDLE_MS', DRAFT_IDLE_MS);
    this.callModel = (route, prompt, onText, signal, meter) =>
      this.chat.streamModel(route, prompt, onText, signal, meter);
    this.candidatesFor = (userId) => this.readCandidates(userId);
  }

  private get production(): boolean {
    return this.config.get<string>('NODE_ENV') === 'production';
  }

  /** As the single chat: outside production the platform's keys are not spent unless AI_CHAT_LIVE_IN_DEV=true. */
  private get platformIsLocal(): boolean {
    return (
      !this.production &&
      this.config.get<string>('AI_CHAT_LIVE_IN_DEV') !== 'true'
    );
  }

  private get draftMaxTokens(): number {
    const value = Number(this.config.get<string>('FUSION_DRAFT_MAX_TOKENS'));
    return Number.isFinite(value) && value >= 256
      ? Math.floor(value)
      : DRAFT_MAX_TOKENS;
  }

  /** Whether the person's plan includes Fusion: the one check, read from the plan table (common/plan-limits.ts) and the person's override. */
  async entitled(userId: string): Promise<boolean> {
    return (await this.chat.plans.allowance(userId)).entitlements[
      FUSION_ENTITLEMENT
    ];
  }

  /** Throws 402 `code: "plan_limit"`, `measure: "fusion_models"`, unless the plan includes Fusion. */
  assertEntitled(userId: string): Promise<void> {
    return this.chat.plans.assertEntitled(userId, FUSION_ENTITLEMENT, {
      action: 'Upgrade to use it, or choose a single model.',
    });
  }

  /** The candidates of each source this person could pay with, the first that can fuse chosen: the local test model when they chose it while developing, else their own keys when two or more providers answer, else Axya's keys, else the local test model while developing. */
  private async readCandidates(userId: string) {
    const [keySet, platform, prefs, allowance] = await Promise.all([
      this.keys.keySet(userId),
      this.platform.state(),
      this.chat.preferences(userId),
      this.chat.plans.allowance(userId),
    ]);
    const local = this.production ? [] : localCandidates();
    if (!this.production && prefs.provider === LOCAL_PROVIDER)
      return {
        source: 'local' as const,
        candidates: local,
        reason: null,
        message: null,
      };
    // Each provider the person holds a key for, with its models; one whose list cannot be read has no working key.
    const providers = [...keySet];
    const lists = await Promise.all(
      providers.map((provider) =>
        this.keys.modelsFor(userId, provider).then(
          (models) => ({ provider, models }),
          () => ({ provider, models: [] as ModelInfo[] }),
        ),
      ),
    );
    const own: FusionCandidate[] = lists.flatMap(({ provider, models }) =>
      models
        .filter((m) => isChatModel(m.id))
        .slice(0, MODELS_PER_PROVIDER)
        .map((m) => ({
          provider,
          provider_name: PROVIDERS[provider].name,
          model: m.id,
          name: m.name,
          context_tokens: m.contextTokens,
          maker: provider,
          suggested: m.suggested ?? null,
        })),
    );
    const working = lists.filter((list) => list.models.length > 0);
    if (working.length >= 2)
      return {
        source: 'own' as const,
        candidates: own,
        reason: null,
        message: null,
      };
    const platformOk =
      platformAvailable({
        platformEnabled: platform.enabled,
        platformConfigured: platform.configured,
        planIncludesAssistant: allowance.limits.messages !== 0,
      }) && !this.platformIsLocal;
    if (platformOk) {
      const candidates = this.platformCandidates(
        allowance.entitlements.premium_models,
      );
      if (candidates.length >= 2)
        return {
          source: 'platform' as const,
          candidates,
          reason: null,
          message: null,
        };
    }
    if (local.length)
      return {
        source: 'local' as const,
        candidates: local,
        reason: null,
        message: null,
      };
    if (working.length === 1)
      return {
        source: null,
        candidates: own,
        reason: 'keys' as const,
        message: `Fusion on your own keys needs keys for at least two providers that answer; only ${PROVIDERS[working[0].provider].name} does. Add another in AI settings.`,
      };
    return {
      source: null,
      candidates: [],
      reason: 'none' as const,
      message:
        'Nothing can answer yet: add API keys for two providers in AI settings.',
    };
  }

  /** Axya's own models for Fusion: FUSION_PLATFORM_MODELS (comma-separated ids) when set, else the platform provider's premium (with premium models on the plan), standard, and fast models; through OpenRouter, models of different makers. */
  private platformCandidates(premiumAllowed: boolean): FusionCandidate[] {
    const creds = this.platform.credentials();
    if (!creds) return [];
    const premium = this.platform.premiumModel();
    const listed = (this.config.get<string>('FUSION_PLATFORM_MODELS') ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean);
    const fast: Record<string, string> = {
      anthropic: 'claude-haiku-5-5',
      openai: 'gpt-6-luna',
      openrouter: 'openai/gpt-6-astra',
      gemini: 'gemini-3.5-flash-lite',
    };
    const ids = listed.length
      ? listed
      : [
          premium ?? PLATFORM_PREMIUM_MODELS[creds.provider],
          PLATFORM_DEFAULT_MODELS[creds.provider],
          fast[creds.provider],
        ];
    const unique = [...new Set(ids)].filter(
      (id) => premiumAllowed || id !== premium,
    );
    return unique.map((id, index) => ({
      provider: 'platform',
      provider_name: 'Axya',
      model: id,
      name: modelName(id),
      context_tokens: null,
      maker:
        creds.provider === 'openrouter' && id.includes('/')
          ? id.split('/')[0]
          : creds.provider,
      suggested:
        index === 0
          ? ('flagship' as const)
          : index === unique.length - 1
            ? ('fast' as const)
            : null,
    }));
  }

  /** GET /ai/fusion. */
  async options(userId: string): Promise<FusionOptions> {
    const [entitled, read] = await Promise.all([
      this.entitled(userId),
      this.candidatesFor(userId),
    ]);
    const lineup = read.source ? defaultLineup(read.candidates) : null;
    const plans = listPlans(plansWith(FUSION_ENTITLEMENT));
    const available = entitled && lineup !== null;
    return {
      entitled,
      available,
      reason: !entitled ? 'plan' : lineup ? null : (read.reason ?? 'none'),
      message: !entitled
        ? `Fusion comes with the ${plans} ${plansWith(FUSION_ENTITLEMENT).length === 1 ? 'plan' : 'plans'}.`
        : lineup
          ? null
          : (read.message ?? 'Fewer than two models can answer for you.'),
      plans,
      source: read.source,
      candidates: read.candidates,
      lineup,
      calls: lineup ? lineup.drafters.length + 1 : 0,
      min_drafts: 2,
      max_drafts: 4,
    };
  }

  /** The route a candidate is called with: the person's own key, Axya's key, or the local test model. */
  private async routeFor(
    userId: string,
    candidate: FusionCandidate,
    prefs: Awaited<ReturnType<AiChatService['preferences']>>,
  ): Promise<ChatRoute> {
    const base = {
      temperature: prefs.temperature,
      systemNote: prefs.system_note,
      maxOutputTokens: prefs.max_output_tokens ?? DEFAULT_OUTPUT,
    };
    if (candidate.provider === LOCAL_PROVIDER)
      return {
        ...base,
        source: 'local',
        provider: LOCAL_PROVIDER,
        model: candidate.model,
        modelName: candidate.name,
        credentials: null,
        contextTokens: null,
        temperature: null,
      };
    if (candidate.provider === 'platform') {
      const creds = this.platform.credentials();
      if (!creds)
        throw this.unavailable(
          'Axya’s own models are not set up on this server.',
        );
      return {
        ...base,
        source: 'platform',
        provider: creds.provider,
        model: candidate.model,
        modelName: candidate.name,
        credentials: {
          provider: creds.provider,
          key: creds.key,
          baseUrl: creds.baseUrl,
          guarded: false,
          local: false,
        },
        contextTokens: candidate.context_tokens,
      };
    }
    const provider = candidate.provider as ProviderId;
    const credentials = await this.keys.credentials(userId, provider);
    if (!credentials)
      throw new HttpException(
        {
          message: `Your saved ${PROVIDERS[provider].name} key cannot be read. Add it again in AI settings.`,
          code: 'no_key',
          upgrade: false,
          can_store_keys: this.keys.canStore,
          local_model: !this.production,
        },
        HttpStatus.PAYMENT_REQUIRED,
      );
    return {
      ...base,
      source: 'own',
      provider,
      model: candidate.model,
      modelName: candidate.name,
      credentials,
      contextTokens: candidate.context_tokens,
    };
  }

  private unavailable(message: string) {
    return new HttpException(
      { message, code: 'fusion_unavailable' },
      HttpStatus.BAD_REQUEST,
    );
  }

  /** Everything before the stream: the plan, the lineup checked against what the person can use, the routes, and then the chat's own checks (regeneration, duplicates, limits, storing the question) with every model call counted. Every refusal is an ordinary HTTP error and leaves nothing stored. */
  async prepare(
    userId: string,
    chatId: string,
    body: StreamRequest,
  ): Promise<PreparedFusion> {
    await this.assertEntitled(userId);
    const asked = cleanFusion(body.fusion ?? {});
    const read = await this.candidatesFor(userId);
    const fallback = read.source ? defaultLineup(read.candidates) : null;
    if (!fallback && !asked.drafters)
      throw this.unavailable(
        read.message ??
          'Fewer than two models can answer for you, so there is nothing to fuse.',
      );
    const lineup: FusionLineup = {
      drafters: asked.drafters ?? fallback!.drafters,
      writer:
        asked.writer ?? (asked.drafters ? asked.drafters[0] : fallback!.writer),
    };
    // A lineup of another source than the one chosen by default is allowed when that source can fuse too (the local test model while developing, beside one's keys).
    const askedSource = sourceOf(lineup.drafters[0].provider);
    let candidates = read.candidates;
    if (askedSource !== read.source) {
      if (askedSource === 'local' && !this.production)
        candidates = localCandidates();
      else
        throw this.unavailable(
          read.message ??
            'Those models cannot be fused for you. Choose the models again.',
        );
    }
    const checked = checkLineup(candidates, lineup);
    if (!checked.ok) throw this.unavailable(checked.message);
    const prefs = await this.chat.preferences(userId);
    const drafters = await Promise.all(
      checked.drafters.map((c) => this.routeFor(userId, c, prefs)),
    );
    const writer = await this.routeFor(userId, checked.writer, prefs);
    const prepared = await this.chat.prepare(userId, chatId, body, {
      route: writer,
      calls: drafters.length + 1,
    });
    return {
      ...prepared,
      fusion: {
        source: askedSource,
        drafters: drafters.map((route, index) => ({
          label: labelOf(index),
          route: {
            ...route,
            maxOutputTokens: Math.min(
              route.maxOutputTokens,
              this.draftMaxTokens,
            ),
          },
        })),
        writer,
      },
    };
  }

  /** Answers a prepared fusion, streaming events through `emit`, and stores the reply. Never throws: a failure is an `error` event. */
  async run(
    prepared: PreparedFusion,
    emit: FusionEmit,
    signal: AbortSignal,
  ): Promise<void> {
    const { fusion, userId } = prepared;
    const writer = fusion.writer;
    const started = Date.now();
    const at = () => Date.now() - started;
    emit({
      type: 'meta',
      user_message_id: prepared.question.id,
      regenerate_of: prepared.regenerateOf,
      parent_message_id: prepared.parentMessageId,
      provider: writer.provider,
      provider_name: providerNameOf(writer),
      model: writer.model,
      model_name: writer.modelName,
      source: fusion.source,
    });
    let gathered: PromptContext;
    try {
      gathered = await this.chat.gatherContext(prepared);
    } catch (err) {
      this.logger.error(
        `Reading the conversation for a fusion failed: ${(err as Error)?.message}`,
      );
      await this.chat.plans.give(prepared.usage).catch(() => undefined);
      emit({
        type: 'error',
        message: 'The conversation could not be read. Try again.',
        code: 'unknown',
        retryable: true,
        assistant_message: null,
      });
      return;
    }
    emit({ type: 'sources', sources: gathered.offered.map(sourceEntry) });

    // Each drafter's own prompt, fitted to its own context; one whose context cannot hold the question and its papers is left out.
    const lanes: Lane[] = fusion.drafters.map(({ label, route }) => {
      const fitted = this.chat.fitPrompt(prepared, route, gathered, {
        system: DRAFT_INSTRUCTIONS,
        artifacts: false,
      });
      const lane: Lane = {
        label,
        route,
        providerName: providerNameOf(route),
        prompt: fitted.prompt,
        note: null,
        status: 'running',
        text: '',
        claims: [],
        meter: { requests: 0, inputTokens: 0, outputTokens: 0 },
        offered: 0,
        start: 0,
        end: 0,
      };
      if (fitted.room < 0) {
        lane.prompt = null;
        lane.status = 'left_out';
        lane.note = `${route.modelName} reads ${(route.contextTokens ?? 0).toLocaleString('en-US')} tokens at once, too few for this question with its papers, so it was left out.`;
      } else if (fitted.sent < fitted.total)
        lane.note = `It saw the last ${fitted.sent} of ${fitted.total} messages, as many as fit its context.`;
      return lane;
    });
    const running = lanes.filter((lane) => lane.status === 'running');
    emit({
      type: 'fusion',
      source: fusion.source,
      drafts: lanes.map((lane) => ({
        label: lane.label,
        provider: lane.route.provider,
        provider_name: lane.providerName,
        model: lane.route.model,
        model_name: lane.route.modelName,
        status: lane.status === 'left_out' ? 'left_out' : 'running',
        note: lane.note,
      })),
      writer: {
        provider: writer.provider,
        provider_name: providerNameOf(writer),
        model: writer.model,
        model_name: writer.modelName,
      },
      calls: running.length + 1,
    });

    await Promise.all(
      running.map((lane) =>
        this.draft(prepared, lane, gathered, emit, signal, at),
      ),
    );
    const attempted = lanes.some(
      (lane) =>
        lane.meter.requests > 0 ||
        (lane.route.source === 'local' && lane.status !== 'left_out'),
    );

    const survivors = lanes.filter((lane) => lane.status === 'complete');
    const writerMeter: Meter = { requests: 0, inputTokens: 0, outputTokens: 0 };
    let answer = '';
    let mode: FusionMode = 'none';
    let note: string | null = null;
    let outcome: 'complete' | 'stopped' | 'failed' = 'complete';
    let failure: ChatFailure | null = null;
    let finalRoute = writer;
    let offeredClaims: Partial<Record<string, number>> = {};
    let finalStart: number | null = null;
    let finalEnd: number | null = null;
    const why = (lane: Lane) =>
      `${lane.route.modelName} ${lane.status === 'timeout' ? 'was too slow' : lane.status === 'left_out' ? 'was left out' : lane.status === 'empty' ? 'answered with nothing' : 'failed'}`;

    if (signal.aborted) outcome = 'stopped';
    else if (survivors.length === 0) {
      outcome = 'failed';
      const reasons = lanes.map(
        (lane) => `${lane.route.modelName}: ${lane.note ?? 'no draft'}`,
      );
      failure = new ChatFailure(
        `None of the drafting models finished, so there was nothing to fuse. ${reasons.join(' ')}`,
        lanes.find((lane) => lane.status === 'timeout')
          ? 'timeout'
          : 'fusion_failed',
        true,
      );
    } else if (survivors.length === 1) {
      // One draft: it is the answer as its model wrote it, and says why nothing was fused.
      const only = survivors[0];
      mode = 'single';
      finalRoute = only.route;
      const others = lanes.filter((lane) => lane !== only).map(why);
      note = `Only ${only.route.modelName} finished a draft (${listWords(others)}), so this is its answer alone, not a fusion.`;
      emit({
        type: 'fusing',
        mode: 'single',
        drafts: [only.label],
        message: note,
        trimmed: false,
        writer: {
          provider: only.route.provider,
          provider_name: only.providerName,
          model: only.route.model,
          model_name: only.route.modelName,
        },
      });
      answer = only.text;
      emit({ type: 'text', delta: answer });
    } else {
      mode = 'fused';
      const forFinal = survivors.map((lane) => ({
        label: lane.label,
        modelName: lane.route.modelName,
        claims: lane.claims,
      }));
      // The drafts share what the final model's context has left after everything else, evenly (fusion-format.ts, fitDrafts).
      const room = this.chat.fitPrompt(prepared, writer, gathered, {
        system: FINAL_INSTRUCTIONS,
      }).room;
      const fitted = fitDrafts(forFinal, Math.max(0, Math.floor(room * 0.6)));
      offeredClaims = Object.fromEntries(
        fitted.map((draft) => [draft.label, draft.offered]),
      );
      for (const draft of fitted)
        lanes.find((entry) => entry.label === draft.label)!.offered =
          draft.offered;
      const trimmed = fitted.some((draft) => draft.trimmed);
      const prompt = this.chat.fitPrompt(prepared, writer, gathered, {
        system: FINAL_INSTRUCTIONS,
        after: draftsText(fitted),
      }).prompt;
      emit({
        type: 'fusing',
        mode: 'fused',
        drafts: survivors.map((lane) => lane.label),
        message: trimmed
          ? `The drafts were shortened evenly to fit what ${writer.modelName} reads at once.`
          : null,
        trimmed,
        writer: {
          provider: writer.provider,
          provider_name: providerNameOf(writer),
          model: writer.model,
          model_name: writer.modelName,
        },
      });
      finalStart = at();
      const onText = (delta: string) => {
        if (!delta || signal.aborted) return;
        answer += delta;
        emit({ type: 'text', delta });
      };
      try {
        if (writer.source === 'local') {
          writerMeter.requests = 1;
          await streamScripted(
            localFusedAnswer(
              prepared.question.content,
              fitted.map((draft) => ({
                label: draft.label,
                persona: lanes.find((lane) => lane.label === draft.label)!.route
                  .model,
                offered: draft.offered,
              })),
              gathered.offered.length,
            ),
            onText,
            signal,
            18,
          );
        } else
          await this.callModel(writer, prompt, onText, signal, writerMeter);
        if (signal.aborted) outcome = 'stopped';
        else if (!answer.trim()) {
          outcome = 'failed';
          failure = new ChatFailure(
            `${providerNameOf(writer)} sent back an empty answer when fusing the drafts. Try again, or choose another model to write it.`,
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
              : this.chat.describe(err, providerNameOf(writer), writer);
        }
      }
      finalEnd = at();
    }

    if (!attempted)
      await this.chat.plans.give(prepared.usage).catch(() => undefined);

    // The support marks checked against the claims the final model was given.
    const check = mode === 'fused' ? checkSupport(answer, offeredClaims) : null;
    const finalText = check ? check.text : answer;
    const total: Meter = [
      ...lanes.map((lane) => lane.meter),
      writerMeter,
    ].reduce(
      (sum, m) => ({
        requests: sum.requests + m.requests,
        inputTokens: sum.inputTokens + m.inputTokens,
        outputTokens: sum.outputTokens + m.outputTokens,
      }),
      { requests: 0, inputTokens: 0, outputTokens: 0 },
    );
    const record: FusionRecord = {
      v: 1,
      source: fusion.source,
      mode,
      note:
        note ??
        (outcome === 'stopped' && mode === 'none'
          ? 'Stopped while the models were drafting.'
          : null),
      writer: {
        provider: finalRoute.provider,
        provider_name: providerNameOf(finalRoute),
        model: finalRoute.model,
        name: finalRoute.modelName,
      },
      drafts: lanes.map((lane): StoredDraft => ({
        label: lane.label,
        provider: lane.route.provider,
        provider_name: lane.providerName,
        model: lane.route.model,
        name: lane.route.modelName,
        status: lane.status === 'running' ? 'stopped' : lane.status,
        note: lane.note,
        text: lane.text,
        cut: false,
        claims: lane.claims.map((claim) => claim.text),
        offered:
          mode === 'single' && lane.status === 'complete'
            ? lane.claims.length
            : lane.offered,
        input_tokens: lane.meter.inputTokens,
        output_tokens: lane.meter.outputTokens,
        start_ms: lane.start,
        end_ms: lane.end,
      })),
      support: check
        ? {
            checked: check.checked,
            dropped: check.dropped,
            unverifiable: check.unverifiable,
            own: check.own,
            marks: check.marks,
          }
        : { checked: 0, dropped: 0, unverifiable: 0, own: 0, marks: 0 },
      calls:
        lanes.filter((lane) => lane.status !== 'left_out').length +
        (finalStart !== null ? 1 : 0),
      input_tokens: total.inputTokens,
      output_tokens: total.outputTokens,
      final_start_ms: finalStart,
      final_end_ms: finalEnd,
    };

    // Stored when anything arrived: the answer, or for a stop or a failure before it, the drafts alone, so what was paid for is kept.
    let assistant: StoredMessage | null = null;
    const keep = finalText.trim() || lanes.some((lane) => lane.text.trim());
    if (keep && !(outcome === 'failed' && survivors.length === 0)) {
      try {
        assistant = await this.chat.storeReply(
          { ...prepared, route: finalRoute },
          withFusion(finalText, record),
          outcome,
          total,
          gathered.offered,
          finalText,
        );
      } catch (err) {
        this.logger.error(
          `Could not store a fused reply: ${(err as Error)?.message}`,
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
    // One usage row per model call, so the usage pages add up.
    const durationMs = Date.now() - started;
    await Promise.all([
      ...lanes
        .filter((lane) => lane.meter.requests > 0)
        .map((lane) =>
          this.usage.record({
            userId,
            provider: lane.route.provider,
            model: lane.route.model,
            requests: lane.meter.requests,
            inputTokens: lane.meter.inputTokens,
            outputTokens: lane.meter.outputTokens,
            durationMs: lane.end - lane.start,
            ok: lane.status === 'complete',
            keySource: lane.route.source,
            fusionMessageId: assistant?.id ?? null,
          }),
        ),
      ...(writerMeter.requests > 0
        ? [
            this.usage.record({
              userId,
              provider: writer.provider,
              model: writer.model,
              requests: writerMeter.requests,
              inputTokens: writerMeter.inputTokens,
              outputTokens: writerMeter.outputTokens,
              durationMs: (finalEnd ?? at()) - (finalStart ?? 0),
              ok: outcome === 'complete',
              keySource: writer.source,
              fusionMessageId: assistant?.id ?? null,
            }),
          ]
        : []),
    ]);

    if (outcome !== 'stopped')
      void this.notify?.runFinished({
        userId,
        chatId: prepared.chatId,
        messageId: assistant?.id ?? null,
        ok: outcome === 'complete' && Boolean(assistant),
        kind: 'fusion',
      });
    if (outcome === 'complete' && assistant) {
      emit({
        type: 'usage',
        input_tokens: total.inputTokens,
        output_tokens: total.outputTokens,
        requests: total.requests,
        duration_ms: durationMs,
        source: fusion.source,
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

  /** One draft: its own call, its own time limits, its text streamed as `draft` events, and how it ended as `draft_end`. Stop ends it with the rest. */
  private async draft(
    prepared: PreparedFusion,
    lane: Lane,
    gathered: PromptContext,
    emit: FusionEmit,
    signal: AbortSignal,
    at: () => number,
  ): Promise<void> {
    const { route } = lane;
    const controller = new AbortController();
    const stop = () => controller.abort();
    signal.addEventListener('abort', stop, { once: true });
    const local = route.source === 'local';
    const limitMs = local
      ? Math.min(this.localTimeoutMs, this.draftTimeoutMs)
      : this.draftTimeoutMs;
    let slow: 'limit' | 'idle' | null = null;
    const limit = setTimeout(() => {
      slow = 'limit';
      controller.abort();
    }, limitMs);
    let idle: NodeJS.Timeout | null = null;
    const quiet = () => {
      if (idle) clearTimeout(idle);
      idle = setTimeout(
        () => {
          slow = 'idle';
          controller.abort();
        },
        Math.min(this.draftIdleMs, limitMs),
      );
    };
    quiet();
    lane.start = at();
    const onText = (delta: string) => {
      if (!delta || controller.signal.aborted) return;
      lane.text += delta;
      quiet();
      emit({ type: 'draft', label: lane.label, delta });
    };
    try {
      if (local) {
        lane.meter.requests = 1;
        const persona = LOCAL_PERSONAS.find((p) => p.id === route.model);
        await streamScripted(
          localDraft(route.model, {
            question: prepared.question.content,
            historyCount: Math.max(0, (lane.prompt?.messages.length ?? 1) - 1),
            pdfCount: gathered.papers,
            sourceCount: gathered.offered.length,
          }),
          onText,
          controller.signal,
          persona?.pace ?? 30,
          localDraftFault(route.model, prepared.question.content),
        );
      } else
        await this.callModel(
          route,
          lane.prompt!,
          onText,
          controller.signal,
          lane.meter,
        );
      lane.status = lane.text.trim() ? 'complete' : 'empty';
      if (lane.status === 'empty')
        lane.note = `${route.modelName} sent back an empty draft, so it was left out.`;
    } catch (err) {
      if (signal.aborted) lane.status = 'stopped';
      else if (slow) {
        lane.status = 'timeout';
        lane.note =
          slow === 'limit'
            ? `${route.modelName} took longer than ${seconds(limitMs)}, so it was left out.`
            : `${route.modelName} sent nothing for ${seconds(Math.min(this.draftIdleMs, limitMs))}, so it was left out.`;
      } else {
        lane.status = 'failed';
        const failure =
          err instanceof ChatFailure
            ? err
            : this.chat.describe(err, lane.providerName, route);
        lane.note = failure.message;
      }
    } finally {
      clearTimeout(limit);
      if (idle) clearTimeout(idle);
      signal.removeEventListener('abort', stop);
      lane.end = at();
    }
    if (lane.status === 'complete') lane.claims = parseClaims(lane.text);
    if (signal.aborted) return;
    emit({
      type: 'draft_end',
      label: lane.label,
      status: lane.status,
      message: lane.status === 'complete' ? null : lane.note,
      claims: lane.claims.length,
      input_tokens: lane.meter.inputTokens,
      output_tokens: lane.meter.outputTokens,
      duration_ms: lane.end - lane.start,
    });
  }
}
