/**
 * Platform AI: whether people whose plan includes the assistant may use the company's own model keys without bringing their own. Stored in the `platform_settings` table (no row means off), changed only by the root administrator, and read here with a short cache so every assistant request does not query it. Ported from TeXeR; Axya adds OpenRouter as a platform provider, since OPENROUTER_API_KEY is the key it already has, and Google Gemini (GEMINI_API_KEY).
 */
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { PROVIDERS, type ProviderId } from './ai-providers';

const KEY = 'platform_ai';

/** The models the platform's keys answer with when the operators have not chosen one. */
export const PLATFORM_DEFAULT_MODELS = {
  anthropic: 'claude-sonnet-5-5',
  openai: 'gpt-6-luna',
  openrouter: 'anthropic/claude-sonnet-5.5',
  gemini: 'gemini-4-hydrogen',
} as const;

/** The premium model on each platform provider: what a plan with premium models (Max, Ultra, Enterprise) may ask for by name instead of the standard model. Set <PROVIDER>_PREMIUM_CHAT_MODEL to change it. */
export const PLATFORM_PREMIUM_MODELS = {
  anthropic: 'claude-opus-5-5',
  openai: 'gpt-6-astra',
  openrouter: 'anthropic/claude-opus-5.5',
  gemini: 'gemini-4-carbon',
} as const;

export interface PlatformAiState {
  /** The administrator's switch. Off by default: the assistant then works only with people's own keys. */
  enabled: boolean;
  /** A platform key is set in the environment, so the platform path could answer. */
  configured: boolean;
  /** Which provider and model the platform path uses. */
  provider: ProviderId | null;
  model: string | null;
  updated_at: Date | null;
  updated_by: string | null;
}

export interface PlatformCredentials {
  provider: 'anthropic' | 'openai' | 'openrouter' | 'gemini';
  key: string;
  baseUrl: string;
  model: string;
}

@Injectable()
export class PlatformAiService {
  private cache: {
    at: number;
    enabled: boolean;
    updated_at: Date | null;
    updated_by: string | null;
  } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  /**
   * The platform's key from the environment. AI_CHAT_PROVIDER picks one when several are set; otherwise Anthropic, then OpenRouter, then Gemini, then OpenAI. Gemini and OpenAI come after OpenRouter (TeXeR puts OpenAI second) because either key may be set only for embeddings (EMBEDDING_PROVIDER falls back to its provider's chat key), and that alone should not make it the chat key ahead of OpenRouter.
   */
  credentials(): PlatformCredentials | null {
    const get = (name: string) => this.config.get<string>(name)?.trim() || '';
    const explicit = get('AI_CHAT_PROVIDER').toLowerCase();
    const anthropic = get('ANTHROPIC_API_KEY');
    const openrouter = get('OPENROUTER_API_KEY');
    const openai = get('OPENAI_API_KEY');
    const gemini = get('GEMINI_API_KEY');
    const via = {
      anthropic: (): PlatformCredentials => ({
        provider: 'anthropic',
        key: anthropic,
        baseUrl: PROVIDERS.anthropic.baseUrl!,
        model: get('ANTHROPIC_CHAT_MODEL') || PLATFORM_DEFAULT_MODELS.anthropic,
      }),
      openrouter: (): PlatformCredentials => ({
        provider: 'openrouter',
        key: openrouter,
        baseUrl: PROVIDERS.openrouter.baseUrl!,
        model:
          get('OPENROUTER_CHAT_MODEL') || PLATFORM_DEFAULT_MODELS.openrouter,
      }),
      openai: (): PlatformCredentials => ({
        provider: 'openai',
        key: openai,
        baseUrl: get('OPENAI_BASE_URL') || PROVIDERS.openai.baseUrl!,
        model: get('OPENAI_CHAT_MODEL') || PLATFORM_DEFAULT_MODELS.openai,
      }),
      gemini: (): PlatformCredentials => ({
        provider: 'gemini',
        key: gemini,
        baseUrl: PROVIDERS.gemini.baseUrl!,
        model: get('GEMINI_CHAT_MODEL') || PLATFORM_DEFAULT_MODELS.gemini,
      }),
    };
    if (explicit === 'anthropic' && anthropic) return via.anthropic();
    if (explicit === 'openrouter' && openrouter) return via.openrouter();
    if (explicit === 'openai' && openai) return via.openai();
    if (explicit === 'gemini' && gemini) return via.gemini();
    if (anthropic) return via.anthropic();
    if (openrouter) return via.openrouter();
    if (gemini) return via.gemini();
    if (openai) return via.openai();
    return null;
  }

  /** The platform's premium model for its provider, or null when no platform key is set. A request for it on Axya's keys needs the premium_models entitlement. */
  premiumModel(): string | null {
    const creds = this.credentials();
    if (!creds) return null;
    return (
      this.config
        .get<string>(`${creds.provider.toUpperCase()}_PREMIUM_CHAT_MODEL`)
        ?.trim() || PLATFORM_PREMIUM_MODELS[creds.provider]
    );
  }

  async state(): Promise<PlatformAiState> {
    if (!this.cache || Date.now() - this.cache.at > 5_000) {
      const row = await this.prisma.platformSetting.findUnique({
        where: { key: KEY },
      });
      const value = (row?.value ?? {}) as { enabled?: unknown };
      this.cache = {
        at: Date.now(),
        enabled: value.enabled === true,
        updated_at: row?.updated_at ?? null,
        updated_by: row?.updated_by ?? null,
      };
    }
    const creds = this.credentials();
    return {
      enabled: this.cache.enabled,
      configured: !!creds,
      provider: creds?.provider ?? null,
      model: creds?.model ?? null,
      updated_at: this.cache.updated_at,
      updated_by: this.cache.updated_by,
    };
  }

  async setEnabled(
    enabled: boolean,
    actorId: string,
  ): Promise<PlatformAiState> {
    await this.prisma.platformSetting.upsert({
      where: { key: KEY },
      create: { key: KEY, value: { enabled }, updated_by: actorId },
      update: { value: { enabled }, updated_by: actorId },
    });
    this.cache = null;
    return this.state();
  }
}
