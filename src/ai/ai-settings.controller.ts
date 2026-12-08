/**
 * The assistant's settings routes for the new frontend, mirroring TeXeR's ai.controller.ts: whether the assistant can answer for the signed-in person (and if not, why), their own keys, the models a provider offers them, their preferences, and their own usage. Every route acts only on the caller's own rows. Field names are snake_case like the rest of Axya's API.
 */
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Put,
  Query,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Throttle } from '@nestjs/throttler';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { AiChatService } from './ai-chat.service';
import { AiKeysService } from './ai-keys.service';
import { AiUsageService } from './ai-usage.service';
import { PlatformAiService } from './platform-ai.service';
import { platformAvailable } from './ai-access';
import {
  LOCAL_PROVIDER,
  PLATFORM_PROVIDER,
  PROVIDERS,
  PROVIDER_IDS,
  type ModelInfo,
  type ProviderId,
} from './ai-providers';
import { LOCAL_MODEL_ID, LOCAL_MODEL_NAME } from './local-model';
import { modelName } from './model-name';
import {
  AiPreferencesDto,
  ModelsQueryDto,
  SaveKeyDto,
  UsageQueryDto,
} from './dto/ai-layer.dto';

const DAY_MS = 86_400_000;

/** A model as the routes send it. */
function modelJson(m: ModelInfo) {
  return {
    id: m.id,
    name: m.name,
    context_tokens: m.contextTokens,
    max_output_tokens: m.maxOutputTokens,
    tools: m.tools,
    suggested: m.suggested ?? null,
  };
}

/** The date range of a usage query: the last 30 days by default; a bare date as `to` counts the whole of that day. */
export function usageRange(
  query: UsageQueryDto,
  now = new Date(),
): { from: Date; to: Date } {
  let to = query.to ? new Date(query.to) : now;
  if (query.to && /^\d{4}-\d{2}-\d{2}$/.test(query.to))
    to = new Date(to.getTime() + DAY_MS);
  const from = query.from
    ? new Date(query.from)
    : new Date(to.getTime() - 30 * DAY_MS);
  if (from.getTime() >= to.getTime())
    throw new BadRequestException('from must be before to.');
  if (to.getTime() - from.getTime() > 366 * DAY_MS)
    throw new BadRequestException('Ask for at most a year of usage at once.');
  return { from, to };
}

@Controller('ai')
export class AiSettingsController {
  constructor(
    private readonly chat: AiChatService,
    private readonly keys: AiKeysService,
    private readonly usage: AiUsageService,
    private readonly platform: PlatformAiService,
    private readonly config: ConfigService,
  ) {}

  private get production(): boolean {
    return this.config.get<string>('NODE_ENV') === 'production';
  }

  /** Whether the assistant can answer for this person, with what, and if not, why and what fixes it. */
  @Get('status')
  status(@CurrentUser('id') userId: string) {
    return this.chat.statusFor(userId);
  }

  /** The providers a key can be added for, with where to make one. */
  @Get('providers')
  providers() {
    return PROVIDER_IDS.map((id) => ({
      id,
      name: PROVIDERS[id].name,
      key_url: PROVIDERS[id].keyUrl,
      key_prefix: PROVIDERS[id].keyPrefix,
      needs_base_url: id === 'compatible',
    }));
  }

  /** The person's keys: provider, last four characters, and dates. Never the key. */
  @Get('keys')
  async listKeys(@CurrentUser('id') userId: string) {
    this.keys.assertCanStore();
    return { keys: await this.keys.list(userId) };
  }

  /** Checks a key with the provider (one call that lists models), then seals and stores it in place of the person's earlier key for that provider. */
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @Put('keys/:provider')
  saveKey(
    @CurrentUser('id') userId: string,
    @Param('provider') provider: string,
    @Body() body: SaveKeyDto,
  ) {
    return this.keys.save(userId, provider, body.key, body.base_url);
  }

  /** Deletes the key at once. Works even when the server can no longer store keys, so a person can always remove theirs. */
  @Delete('keys/:provider')
  @HttpCode(204)
  async removeKey(
    @CurrentUser('id') userId: string,
    @Param('provider') provider: string,
  ) {
    await this.keys.remove(userId, provider);
  }

  /** The models a provider offers this person, best first, each with its context size and whether it can use tools where the provider says. `refresh=1` asks the provider again instead of using the hour-long cache. */
  @Get('models')
  async models(
    @CurrentUser('id') userId: string,
    @Query() query: ModelsQueryDto,
  ) {
    const { provider } = query;
    if (provider === LOCAL_PROVIDER) {
      if (this.production)
        throw new BadRequestException(
          'The local test model is only available while developing.',
        );
      return {
        provider,
        models: [
          {
            id: LOCAL_MODEL_ID,
            name: LOCAL_MODEL_NAME,
            context_tokens: null,
            max_output_tokens: null,
            tools: false,
            suggested: 'flagship',
          },
        ],
      };
    }
    if (provider === PLATFORM_PROVIDER) {
      const [state, plan] = await Promise.all([
        this.platform.state(),
        this.chat.planIncludesAssistant(userId),
      ]);
      if (
        !platformAvailable({
          platformEnabled: state.enabled,
          platformConfigured: state.configured,
          planIncludesAssistant: plan,
        }) ||
        !state.model
      )
        return { provider, models: [] };
      return {
        provider,
        models: [
          {
            id: state.model,
            name: modelName(state.model),
            context_tokens: null,
            max_output_tokens: null,
            tools: null,
            suggested: 'flagship',
          },
        ],
      };
    }
    const refresh = query.refresh === '1' || query.refresh === 'true';
    const models = await this.keys.modelsFor(
      userId,
      provider as ProviderId,
      refresh,
    );
    return { provider, models: models.map(modelJson) };
  }

  @Get('preferences')
  preferences(@CurrentUser('id') userId: string) {
    return this.chat.preferences(userId);
  }

  /** Default provider and model, temperature (never sent to Anthropic models), the longest answer, and a note of at most 2,000 characters added to the instructions. A field left out is kept; null clears it. */
  @Patch('preferences')
  savePreferences(
    @CurrentUser('id') userId: string,
    @Body() body: AiPreferencesDto,
  ) {
    return this.chat.savePreferences(userId, body);
  }

  /** The person's own use for a date range, by provider, model, and whose key paid. */
  @Get('usage')
  usageSummary(
    @CurrentUser('id') userId: string,
    @Query() query: UsageQueryDto,
  ) {
    const { from, to } = usageRange(query);
    return this.usage.summaryFor(userId, from, to);
  }
}
