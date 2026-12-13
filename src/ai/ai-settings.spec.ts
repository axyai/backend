import type { AdminRequest } from '../admin/admin.guard';
import type { StepUpService } from '../admin/step-up.service';
import type { AuditService } from '../audit/audit.service';
import {
  ForbiddenException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { AiSettingsController, usageRange } from './ai-settings.controller';
import { AiChatService } from './ai-chat.service';
import { AiKeysService } from './ai-keys.service';
import { AiUsageService } from './ai-usage.service';
import { PlatformAiService } from './platform-ai.service';
import { PlatformAiController } from './platform-ai.controller';
import {
  AiPreferencesDto,
  PlatformAiDto,
  UsageQueryDto,
} from './dto/ai-layer.dto';
import type { PDFService } from '../modules/pdf/pdf.service';
import { RootAdminGuard, isRootAdmin } from '../common/root-admin.guard';
import {
  aiStore,
  firstArg,
  ids,
  pipeErrors,
  world,
} from '../common/access/fake-prisma.testing-spec';

function setup(env: Record<string, string> = {}) {
  const w = world();
  const store = aiStore(w);
  const values: Record<string, string> = {
    NODE_ENV: 'test',
    AI_KEY_SECRET: 's'.repeat(40),
    ...env,
  };
  const config = {
    get: (name: string) => values[name],
  } as unknown as ConfigService;
  const keys = new AiKeysService(w.prisma, config);
  const usage = new AiUsageService(w.prisma);
  const platform = new PlatformAiService(w.prisma, config);
  const chat = new AiChatService(
    config,
    w.prisma,
    usage,
    keys,
    platform,
    {} as PDFService,
  );
  const controller = new AiSettingsController(
    chat,
    keys,
    usage,
    platform,
    config,
  );
  return { w, store, keys, platform, controller, config };
}

describe('GET /ai/status', () => {
  it('says nothing can answer yet, and what would fix it', async () => {
    const { controller } = setup();
    expect(await controller.status(ids.owner)).toMatchObject({
      available: false,
      reason: 'no_key',
      upgrade: false,
      actions: ['add_key', 'use_local'],
      can_store_keys: true,
      keys_message: null,
      platform: { enabled: false, available: false },
      keys: [],
      local_model: true,
    });
  });

  it('offers an upgrade when Platform AI is on and the account has no messages on Axya’s keys, and nothing local in production', async () => {
    const { controller, store } = setup({
      NODE_ENV: 'production',
      ANTHROPIC_API_KEY: 'sk-ant-platform',
    });
    store.settings.push({ key: 'platform_ai', value: { enabled: true } });
    store.planOverrides.push({ user_id: ids.owner, limits: { messages: 0 } });
    expect(await controller.status(ids.owner)).toMatchObject({
      available: false,
      upgrade: true,
      actions: ['add_key', 'upgrade'],
      platform: { enabled: true, configured: true, included: false },
      local_model: false,
    });
  });

  it('answers on the platform for a live paid plan, naming its model', async () => {
    const { controller, store } = setup({ ANTHROPIC_API_KEY: 'sk-ant-x' });
    store.settings.push({ key: 'platform_ai', value: { enabled: true } });
    store.users.find((u) => u.id === ids.owner)!.subscription_tier = 'pro';
    const status = await controller.status(ids.owner);
    expect(status).toMatchObject({
      available: true,
      source: 'platform',
      platform: { available: true, model: 'claude-sonnet-5-5' },
    });
    expect(JSON.stringify(status)).not.toContain('sk-ant-x');
  });

  it('says when keys cannot be stored, and the keys list answers 503', async () => {
    const { controller } = setup({ AI_KEY_SECRET: '' });
    expect(await controller.status(ids.owner)).toMatchObject({
      can_store_keys: false,
      actions: ['use_local'],
      keys_message:
        'This server cannot store API keys yet: an administrator must set AI_KEY_SECRET.',
    });
    await expect(controller.listKeys(ids.owner)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });
});

describe('the platform keys', () => {
  it('prefer Anthropic, then OpenRouter, then Gemini, then OpenAI, unless AI_CHAT_PROVIDER says otherwise', () => {
    const creds = (env: Record<string, string>) =>
      setup(env).platform.credentials();
    expect(creds({})).toBeNull();
    expect(creds({ OPENROUTER_API_KEY: 'sk-or-x' })).toMatchObject({
      provider: 'openrouter',
      model: 'anthropic/claude-sonnet-5.5',
    });
    expect(
      creds({ OPENROUTER_API_KEY: 'sk-or-x', OPENAI_API_KEY: 'sk-x' }),
    ).toMatchObject({ provider: 'openrouter' });
    expect(
      creds({
        OPENROUTER_API_KEY: 'sk-or-x',
        OPENAI_API_KEY: 'sk-x',
        AI_CHAT_PROVIDER: 'openai',
      }),
    ).toMatchObject({ provider: 'openai', model: 'gpt-6-luna' });
    expect(
      creds({ ANTHROPIC_API_KEY: 'sk-ant-x', OPENROUTER_API_KEY: 'sk-or-x' }),
    ).toMatchObject({ provider: 'anthropic', model: 'claude-sonnet-5-5' });
    expect(
      creds({
        ANTHROPIC_API_KEY: 'sk-ant-x',
        ANTHROPIC_CHAT_MODEL: 'claude-opus-5-5',
      }),
    ).toMatchObject({ model: 'claude-opus-5-5' });
  });

  it('take Gemini after OpenRouter and before OpenAI, with its own standard and premium models', () => {
    const platform = (env: Record<string, string>) => setup(env).platform;
    expect(
      platform({ GEMINI_API_KEY: 'g-x', OPENAI_API_KEY: 'sk-x' }).credentials(),
    ).toMatchObject({
      provider: 'gemini',
      model: 'gemini-4-hydrogen',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    });
    expect(
      platform({
        GEMINI_API_KEY: 'g-x',
        OPENROUTER_API_KEY: 'sk-or-x',
      }).credentials(),
    ).toMatchObject({ provider: 'openrouter' });
    const chosen = platform({
      GEMINI_API_KEY: 'g-x',
      ANTHROPIC_API_KEY: 'sk-ant-x',
      AI_CHAT_PROVIDER: 'gemini',
      GEMINI_CHAT_MODEL: 'gemini-3.8-flash',
      GEMINI_PREMIUM_CHAT_MODEL: 'gemini-4-argon',
    });
    expect(chosen.credentials()).toMatchObject({
      provider: 'gemini',
      model: 'gemini-3.8-flash',
    });
    expect(chosen.premiumModel()).toBe('gemini-4-argon');
    expect(platform({ GEMINI_API_KEY: 'g-x' }).premiumModel()).toBe(
      'gemini-4-carbon',
    );
  });
});

describe('GET /ai/models', () => {
  it('lists the local test model outside production only', async () => {
    expect(
      (await setup().controller.models(ids.owner, { provider: 'local' }))
        .models,
    ).toEqual([expect.objectContaining({ id: 'local-test-model' })]);
    await expect(
      setup({ NODE_ENV: 'production' }).controller.models(ids.owner, {
        provider: 'local',
      }),
    ).rejects.toThrow(
      'The local test model is only available while developing.',
    );
  });

  it('lists the platform model only when the platform can answer', async () => {
    const t = setup({ OPENROUTER_API_KEY: 'sk-or-x' });
    expect(
      await t.controller.models(ids.owner, { provider: 'platform' }),
    ).toEqual({ provider: 'platform', models: [] });
    const fresh = setup({ OPENROUTER_API_KEY: 'sk-or-x' });
    fresh.store.settings.push({
      key: 'platform_ai',
      value: { enabled: true },
    });
    fresh.store.users.find((u) => u.id === ids.owner)!.subscription_tier =
      'enterprise';
    expect(
      (await fresh.controller.models(ids.owner, { provider: 'platform' }))
        .models,
    ).toEqual([
      expect.objectContaining({
        id: 'anthropic/claude-sonnet-5.5',
        name: 'Claude Sonnet 5.5',
      }),
    ]);
  });

  it('needs a key before listing a provider’s models', async () => {
    await expect(
      setup().controller.models(ids.owner, { provider: 'openai' }),
    ).rejects.toThrow('Add a key for that provider first.');
  });
});

describe('preferences', () => {
  it('checks the body in plain words', async () => {
    expect(await pipeErrors(AiPreferencesDto, { temperature: 3 })).toEqual([
      'Temperature is between 0 and 2.',
    ]);
    expect(
      await pipeErrors(AiPreferencesDto, { max_output_tokens: 100 }),
    ).toEqual(['The longest answer is between 256 and 128,000 tokens.']);
    expect(
      await pipeErrors(AiPreferencesDto, { system_note: 'x'.repeat(2_001) }),
    ).toEqual(['The note is at most 2,000 characters.']);
    expect(await pipeErrors(AiPreferencesDto, { provider: 'nobody' })).toEqual([
      'The provider must be one of anthropic, openai, gemini, openrouter, mistral, groq, xai, deepseek, compatible, platform, or local.',
    ]);
    expect(
      await pipeErrors(AiPreferencesDto, {
        provider: null,
        model: null,
        temperature: null,
        max_output_tokens: null,
        system_note: null,
      }),
    ).toEqual([]);
  });

  it('saves what was sent, keeps what was left out, and clears what is null', async () => {
    const { controller } = setup();
    await controller.savePreferences(ids.owner, {
      provider: 'anthropic',
      model: 'claude-opus-5-5',
      temperature: 0.5,
      system_note: '  Answer briefly.  ',
    });
    expect(
      await controller.savePreferences(ids.owner, {
        temperature: null,
        max_output_tokens: 2_000,
      }),
    ).toEqual({
      provider: 'anthropic',
      model: 'claude-opus-5-5',
      temperature: null,
      max_output_tokens: 2_000,
      system_note: 'Answer briefly.',
    });
    expect(await controller.preferences(ids.stranger)).toEqual({
      provider: null,
      model: null,
      temperature: null,
      max_output_tokens: null,
      system_note: null,
    });
  });

  it('refuses the local test model as a default in production', async () => {
    await expect(
      setup({ NODE_ENV: 'production' }).controller.savePreferences(ids.owner, {
        provider: 'local',
      }),
    ).rejects.toThrow(
      'The local test model is only available while developing.',
    );
  });
});

describe('GET /ai/usage', () => {
  it('reads a date range, the last 30 days by default', async () => {
    const now = new Date('2026-11-11T12:00:00Z');
    expect(usageRange({}, now)).toEqual({
      from: new Date('2026-10-12T12:00:00Z'),
      to: now,
    });
    expect(usageRange({ from: '2026-11-01', to: '2026-11-30' })).toEqual({
      from: new Date('2026-11-01T00:00:00Z'),
      to: new Date('2026-12-01T00:00:00Z'),
    });
    expect(() => usageRange({ from: '2026-11-30', to: '2026-11-01' })).toThrow(
      'from must be before to.',
    );
    expect(() => usageRange({ from: '2024-01-01', to: '2026-01-01' })).toThrow(
      'Ask for at most a year of usage at once.',
    );
    expect(await pipeErrors(UsageQueryDto, { from: 'soon' }, 'query')).toEqual([
      'from must be a date, such as 2026-11-01.',
    ]);
  });

  it('sums only the caller’s own rows, by model and key source', async () => {
    const { controller, w } = setup();
    w.mocks.aiUsage.groupBy.mockResolvedValue([
      {
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
        key_source: 'own',
        _sum: { requests: 2, input_tokens: 100, output_tokens: 50 },
        _count: { _all: 2 },
        _max: { created_at: new Date('2026-11-02T00:00:00Z') },
      },
    ]);
    w.mocks.aiUsage.aggregate.mockResolvedValue({
      _sum: { input_tokens: 100, output_tokens: 50 },
      _count: { _all: 2 },
    });
    const summary = await controller.usageSummary(ids.owner, {
      from: '2026-11-01',
      to: '2026-11-30',
    });
    expect(summary.totals).toEqual({
      calls: 2,
      input_tokens: 100,
      output_tokens: 50,
    });
    expect(summary.by_model).toEqual([
      {
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
        key_source: 'own',
        calls: 2,
        requests: 2,
        input_tokens: 100,
        output_tokens: 50,
        last_used_at: new Date('2026-11-02T00:00:00Z'),
      },
    ]);
    expect(
      firstArg<{ where: { user_id: string } }>(w.mocks.aiUsage.groupBy).where
        .user_id,
    ).toBe(ids.owner);
  });
});

describe('Platform AI and the root administrator', () => {
  it('knows the administrator by ADMIN_EMAIL, in any case, and nobody when it is unset', () => {
    expect(isRootAdmin('Admin@Axya.org', 'admin@axya.org')).toBe(true);
    expect(isRootAdmin('admin@axya.org', ' ADMIN@AXYA.ORG ')).toBe(true);
    expect(isRootAdmin('someone@axya.org', 'admin@axya.org')).toBe(false);
    expect(isRootAdmin('admin@axya.org', undefined)).toBe(false);
    expect(isRootAdmin('', '')).toBe(false);
    expect(isRootAdmin(undefined, 'admin@axya.org')).toBe(false);
  });

  it('lets only the administrator through the guard', () => {
    const context = (email: string) =>
      ({
        switchToHttp: () => ({ getRequest: () => ({ user: { email } }) }),
      }) as unknown as ExecutionContext;
    const guard = (adminEmail?: string) =>
      new RootAdminGuard({
        get: () => adminEmail,
      } as unknown as ConfigService);
    expect(guard('admin@axya.org').canActivate(context('ADMIN@axya.org'))).toBe(
      true,
    );
    expect(() =>
      guard('admin@axya.org').canActivate(context('owner@example.com')),
    ).toThrow(ForbiddenException);
    expect(() =>
      guard(undefined).canActivate(context('admin@axya.org')),
    ).toThrow('Only the administrator can do that.');
  });

  it('is off with no row, and the switch turns it on and off', async () => {
    const { platform, store } = setup({ OPENROUTER_API_KEY: 'sk-or-x' });
    // The switch needs a fresh confirmation from the administrator's authenticator (admin/step-up.service.ts) and is written to the audit log; both are stood in for here.
    const stepUp = { assertFresh: jest.fn().mockResolvedValue(undefined) };
    const audit = { record: jest.fn().mockResolvedValue(undefined) };
    const controller = new PlatformAiController(
      platform,
      stepUp as unknown as StepUpService,
      audit as unknown as AuditService,
    );
    const asAdmin = {
      admin: {
        id: ids.admin,
        email: 'admin@axya.org',
        session_id: 's-1',
        role: 'root',
      },
      headers: {},
    } as unknown as AdminRequest;
    expect(await controller.state()).toMatchObject({
      enabled: false,
      configured: true,
      provider: 'openrouter',
    });
    expect(await controller.set(asAdmin, { enabled: true })).toMatchObject({
      enabled: true,
      updated_by: ids.admin,
    });
    expect(store.settings[0]).toMatchObject({
      key: 'platform_ai',
      value: { enabled: true },
    });
    expect(await controller.set(asAdmin, { enabled: false })).toMatchObject({
      enabled: false,
    });
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'admin.platform_ai.update',
        before: { enabled: false },
        after: { enabled: true },
        outcome: 'done',
      }),
    );
    stepUp.assertFresh.mockRejectedValueOnce(
      new ForbiddenException(
        'Confirm with a code from your authenticator app to do this.',
      ),
    );
    await expect(controller.set(asAdmin, { enabled: true })).rejects.toThrow(
      'Confirm with a code',
    );
    expect(store.settings[0]).toMatchObject({ value: { enabled: false } });
    expect(await pipeErrors(PlatformAiDto, { enabled: 'yes' })).toEqual([
      'enabled must be true or false.',
    ]);
  });
});
