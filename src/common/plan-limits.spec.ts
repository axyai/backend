import { readFileSync } from 'fs';
import { join } from 'path';
import type { ConfigService } from '@nestjs/config';
import { HttpException } from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  HARD_LIMITS,
  PLAN_TABLE,
  allowanceFor,
  effectivePlan,
  limitsTable,
  monthStart,
  nextMonthStart,
  plansWith,
  uploadLimit,
} from './plan-limits';
import { PlanLimitException, PlanLimitsService } from './plan-limits.service';
import {
  aiStore,
  firstArg,
  ids,
  planStore,
  world,
} from './access/fake-prisma.testing-spec';
import { AiChatService } from '../ai/ai-chat.service';
import { AiChatController } from '../ai/ai-chat.controller';
import { AIController } from '../ai/ai.controller';
import type { AIService } from '../ai/ai.service';
import { AiKeysService } from '../ai/ai-keys.service';
import { AiUsageService } from '../ai/ai-usage.service';
import { PlatformAiService } from '../ai/platform-ai.service';
import { UserRateLimit } from '../ai/ai-limits';
import type { StreamMessageDto } from '../ai/dto/ai-layer.dto';
import type { PDFService } from '../modules/pdf/pdf.service';
import {
  FakeSse,
  GOOD_KEY,
  startFakeProvider,
  type FakeProvider,
} from '../ai/fake-provider.testing-spec';
import { StorageController } from '../modules/storage/storage.controller';
import type { StorageService } from '../modules/storage/storage.service';
import { PDFController } from '../modules/pdf/pdf.controller';
import { PdfReadingService } from '../modules/pdf/pdf-reading.service';
import { ProjectMembersService } from '../project-members/project-members.service';
import { ChatParticipantsService } from '../chat-participants/chat-participants.service';
import type { CollaborationInviteService } from '../modules/collaboration/collaboration-invite.service';
import type { LiveEvents } from '../yjs/live-events.service';

const MB = 1024 * 1024;
const NOV = new Date('2026-11-12T04:00:00Z');

/** The plan service over the in-memory plan tables, with people whose plans a test sets. */
function plans(people: Record<string, { tier: string; status?: string }>) {
  const w = world();
  const store = planStore(w.mocks);
  w.mocks.user.findUnique.mockImplementation(
    (args: { where: { id: string } }) => {
      const person = people[args.where.id];
      return Promise.resolve(
        person
          ? {
              id: args.where.id,
              full_name: 'Emmy Noether',
              subscription_tier: person.tier,
              subscription_status: person.status ?? 'active',
            }
          : null,
      );
    },
  );
  const service = new PlanLimitsService(w.prisma);
  service.now = () => NOV;
  return { w, store, service };
}

const refusal = async (promise: Promise<unknown>) => {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(PlanLimitException);
  expect((error as HttpException).getStatus()).toBe(402);
  return (error as PlanLimitException).body;
};

describe('the plan table', () => {
  it('holds the owner’s numbers, with null for unlimited', () => {
    expect(PLAN_TABLE.free.limits).toEqual({
      messages: 10,
      files_per_upload: 2,
      upload_bytes: 10 * MB,
      upload_pages: 50,
      audio_recordings: 3,
      video_seconds: 60,
    });
    expect(PLAN_TABLE.pro.limits).toMatchObject({
      messages: 500,
      files_per_upload: 10,
      upload_bytes: 50 * MB,
      upload_pages: 1_000,
      audio_recordings: 100,
      video_seconds: 10 * 3600,
    });
    expect(PLAN_TABLE.max.limits).toMatchObject({
      messages: 2_000,
      files_per_upload: 30,
      upload_bytes: 150 * MB,
      upload_pages: 10_000,
      audio_recordings: 400,
      video_seconds: 50 * 3600,
    });
    expect(
      Object.values(PLAN_TABLE.ultra.limits).every((v) => v === null),
    ).toBe(true);
    expect(
      Object.values(PLAN_TABLE.enterprise.limits).every((v) => v === null),
    ).toBe(true);
  });

  it('turns features on by plan', () => {
    expect(plansWith('tools')).toEqual(['pro', 'max', 'ultra']);
    expect(plansWith('texer')).toEqual(['pro', 'max', 'ultra']);
    expect(plansWith('connections')).toEqual(['max', 'ultra']);
    expect(plansWith('team_members')).toEqual(['max', 'ultra']);
    expect(plansWith('premium_models')).toEqual(['max', 'ultra']);
    expect(plansWith('collaboration')).toEqual(['ultra']);
    expect(plansWith('fusion_models')).toEqual(['ultra']);
    expect(Object.values(PLAN_TABLE.free.entitlements).some(Boolean)).toBe(
      false,
    );
  });

  it('counts a paid plan only while its subscription is live', () => {
    expect(effectivePlan('max', 'active')).toBe('max');
    expect(effectivePlan('MAX', 'Trialing')).toBe('max');
    expect(effectivePlan('pro', 'cancelling')).toBe('pro');
    expect(effectivePlan('pro', 'paused')).toBe('free');
    expect(effectivePlan('pro', 'payment_failed')).toBe('free');
    expect(effectivePlan('free', 'cancelled')).toBe('free');
    expect(effectivePlan('gold', 'active')).toBe('free');
    expect(effectivePlan(null, null)).toBe('free');
  });

  it('applies an override that has not ended, and ignores one that has or a value that is not a number', () => {
    const later = {
      limits: { messages: 5_000, upload_pages: null },
      entitlements: { team_members: true },
      expires_at: '2027-01-01T00:00:00Z',
    };
    const changed = allowanceFor(
      'enterprise',
      'active',
      { limits: { messages: 50 }, entitlements: { fusion_models: false } },
      NOV,
    );
    expect(changed).toMatchObject({ plan: 'enterprise', overridden: true });
    expect(changed.limits.messages).toBe(50);
    expect(changed.entitlements.fusion_models).toBe(false);
    const raised = allowanceFor('free', 'active', later, NOV);
    expect(raised.limits.messages).toBe(5_000);
    expect(raised.limits.upload_pages).toBeNull();
    expect(raised.entitlements.team_members).toBe(true);
    const ended = allowanceFor(
      'free',
      'active',
      { ...later, expires_at: '2026-11-01T00:00:00Z' },
      NOV,
    );
    expect(ended).toMatchObject({ overridden: false });
    expect(ended.limits.messages).toBe(10);
    expect(
      allowanceFor(
        'free',
        'active',
        { limits: { messages: 'lots', files_per_upload: -1 } },
        NOV,
      ).overridden,
    ).toBe(false);
  });

  it('keeps every upload under the hard ceiling, and says when the ceiling is what binds', () => {
    expect(uploadLimit(PLAN_TABLE.free.limits, 'upload_bytes')).toEqual({
      limit: 10 * MB,
      ceiling: false,
    });
    expect(uploadLimit(PLAN_TABLE.ultra.limits, 'upload_bytes')).toEqual({
      limit: HARD_LIMITS.upload_bytes,
      ceiling: true,
    });
    expect(uploadLimit(PLAN_TABLE.ultra.limits, 'upload_pages')).toEqual({
      limit: 20_000,
      ceiling: true,
    });
    expect(HARD_LIMITS.upload_bytes).toBeGreaterThan(
      PLAN_TABLE.max.limits.upload_bytes!,
    );
  });

  it('counts calendar months in UTC, across a year', () => {
    expect(monthStart(new Date('2026-11-30T23:59:59Z')).toISOString()).toBe(
      '2026-11-01T00:00:00.000Z',
    );
    expect(nextMonthStart(new Date('2026-12-31T23:59:59Z')).toISOString()).toBe(
      '2027-01-01T00:00:00.000Z',
    );
    // 1 December at 01:00 in Asia is still 30 November in UTC.
    expect(
      monthStart(new Date('2026-12-01T01:00:00+09:00')).toISOString(),
    ).toBe('2026-11-01T00:00:00.000Z');
  });

  it('serves the table publicly in one shape', () => {
    const table = limitsTable();
    expect(table.plans.map((p) => p.plan)).toEqual([
      'free',
      'pro',
      'max',
      'ultra',
      'enterprise',
    ]);
    expect(table.plans[0].limits.messages).toBe(10);
    expect(table.hard_limits.upload_bytes).toBe(200 * MB);
    expect(table.resets).toBe('monthly_utc');
  });
});

describe('counting a month', () => {
  it('counts up to the limit, then refuses with a body the page can act on', async () => {
    const { service, store } = plans({ [ids.owner]: { tier: 'free' } });
    for (let i = 0; i < 10; i++)
      await service.takeMessage(ids.owner, 'platform');
    const body = await refusal(service.takeMessage(ids.owner, 'local'));
    expect(body).toEqual({
      statusCode: 402,
      code: 'plan_limit',
      measure: 'messages',
      plan: 'free',
      plan_name: 'Free',
      limit: 10,
      used: 10,
      requested: 1,
      resets_at: '2026-12-01T00:00:00.000Z',
      upgrade: true,
      retry_after: null,
      message:
        'You have used all 10 messages on the Free plan this month. They reset on 1 December, or upgrade for more.',
    });
    expect(store.planUsage).toEqual([
      expect.objectContaining({ measure: 'messages', used: 10 }),
    ]);
  });

  it('lets only one of two requests racing for the last message through', async () => {
    const { service, store } = plans({ [ids.owner]: { tier: 'free' } });
    store.planUsage.push({
      user_id: ids.owner,
      measure: 'messages',
      period: monthStart(NOV),
      used: 9,
    });
    const results = await Promise.allSettled([
      service.takeMessage(ids.owner, 'platform'),
      service.takeMessage(ids.owner, 'platform'),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect(store.planUsage[0].used).toBe(10);
  });

  it('makes the month’s first row once when two requests start it together', async () => {
    const { service, store } = plans({ [ids.owner]: { tier: 'pro' } });
    await Promise.all([
      service.takeMessage(ids.owner, 'platform'),
      service.takeMessage(ids.owner, 'platform'),
    ]);
    expect(store.planUsage).toHaveLength(1);
    expect(store.planUsage[0].used).toBe(2);
  });

  it('starts again on the first of the month', async () => {
    const { service, store } = plans({ [ids.owner]: { tier: 'free' } });
    store.planUsage.push({
      user_id: ids.owner,
      measure: 'messages',
      period: monthStart(NOV),
      used: 10,
    });
    await refusal(service.takeMessage(ids.owner, 'platform'));
    service.now = () => new Date('2026-12-01T00:00:00Z');
    await service.takeMessage(ids.owner, 'platform');
    expect(
      store.planUsage.map((r) => [
        new Date(r.period as Date).toISOString().slice(0, 10),
        r.used,
      ]),
    ).toEqual([
      ['2026-11-01', 10],
      ['2026-12-01', 1],
    ]);
  });

  it('records answers on the person’s own key without counting them against the month', async () => {
    const { service, store } = plans({ [ids.owner]: { tier: 'free' } });
    store.planUsage.push({
      user_id: ids.owner,
      measure: 'messages',
      period: monthStart(NOV),
      used: 10,
    });
    await service.takeMessage(ids.owner, 'own');
    await service.takeMessage(ids.owner, 'own');
    const usage = await service.usageFor(ids.owner);
    expect(usage.measures.messages).toEqual({
      used: 10,
      limit: 10,
      remaining: 0,
    });
    expect(usage.measures.messages_own_key).toEqual({
      used: 2,
      limit: null,
      remaining: null,
    });
  });

  it('gives a count back, never below zero', async () => {
    const { service, store } = plans({ [ids.owner]: { tier: 'free' } });
    const ticket = await service.takeMessage(ids.owner, 'platform');
    await service.give(ticket);
    await service.give(ticket);
    expect(store.planUsage[0].used).toBe(0);
  });

  it('follows an override, and never limits an unlimited plan', async () => {
    const { service, store } = plans({
      [ids.owner]: { tier: 'free' },
      [ids.admin]: { tier: 'ultra' },
    });
    store.planOverrides.push({ user_id: ids.owner, limits: { messages: 1 } });
    await service.takeMessage(ids.owner, 'platform');
    expect(
      (await refusal(service.takeMessage(ids.owner, 'platform'))).message,
    ).toBe(
      'You have used your 1 message on the Free plan this month. They reset on 1 December, or upgrade for more.',
    );
    for (let i = 0; i < 25; i++)
      await service.takeMessage(ids.admin, 'platform');
    expect((await service.usageFor(ids.admin)).measures.messages).toEqual({
      used: 25,
      limit: null,
      remaining: null,
    });
  });

  it('counts audio and video for the features that use them', async () => {
    const { service } = plans({ [ids.owner]: { tier: 'free' } });
    for (let i = 0; i < 3; i++)
      await service.take(ids.owner, 'audio_recordings');
    expect(
      (await refusal(service.take(ids.owner, 'audio_recordings'))).message,
    ).toBe(
      'You have used all 3 audio recordings on the Free plan this month. They reset on 1 December, or upgrade for more.',
    );
    await service.take(ids.owner, 'video_seconds', 40);
    const video = await refusal(service.take(ids.owner, 'video_seconds', 30));
    expect(video).toMatchObject({
      measure: 'video_seconds',
      limit: 60,
      used: 40,
      requested: 30,
    });
    expect(video.message).toBe(
      'This needs 1 minute of video analysis, and the Free plan has 1 minute left this month. It resets on 1 December, or upgrade for more.',
    );
  });

  it('reports the month for GET /usage/me', async () => {
    const { service, store } = plans({ [ids.owner]: { tier: 'pro' } });
    store.planUsage.push({
      user_id: ids.owner,
      measure: 'messages',
      period: monthStart(NOV),
      used: 120,
    });
    expect(await service.usageFor(ids.owner)).toMatchObject({
      plan: 'pro',
      plan_name: 'Pro',
      period: {
        start: '2026-11-01T00:00:00.000Z',
        resets_at: '2026-12-01T00:00:00.000Z',
      },
      measures: {
        messages: { used: 120, limit: 500, remaining: 380 },
        audio_recordings: { used: 0, limit: 100 },
      },
      limits: {
        files_per_upload: 10,
        upload_bytes: 50 * MB,
        upload_pages: 1_000,
      },
      entitlements: { tools: true, texer: true, team_members: false },
      hard_limits: HARD_LIMITS,
    });
  });
});

describe('features a plan turns on', () => {
  it('names the plans that include a feature, and whose plan it is', async () => {
    const { service } = plans({ [ids.owner]: { tier: 'pro' } });
    expect(
      (await refusal(service.assertEntitled(ids.owner, 'premium_models')))
        .message,
    ).toBe(
      'Premium models come with the Max and Ultra plans. Upgrade to use it.',
    );
    const owned = await refusal(
      service.assertEntitled(ids.owner, 'team_members', {
        owner: "This project's owner, Emmy Noether,",
      }),
    );
    expect(owned).toMatchObject({
      measure: 'team_members',
      upgrade: false,
      limit: null,
      resets_at: null,
    });
    expect(owned.message).toBe(
      "Adding team members comes with the Max and Ultra plans. This project's owner, Emmy Noether, is on the Pro plan; ask them to upgrade.",
    );
    await expect(
      service.assertEntitled(ids.owner, 'tools'),
    ).resolves.toBeUndefined();
  });
});

const SECRET = 'a-test-secret-for-sealing-keys-0123456789';
let fake: FakeProvider;
beforeAll(async () => {
  fake = await startFakeProvider();
});
afterAll(async () => {
  await fake.close();
});

function chatSetup() {
  const w = world();
  const store = aiStore(w);
  const values: Record<string, string> = {
    NODE_ENV: 'test',
    AI_KEY_SECRET: SECRET,
  };
  const config = {
    get: (name: string) => values[name],
  } as unknown as ConfigService;
  const keys = new AiKeysService(w.prisma, config);
  keys.keyChecks = new UserRateLimit(1_000, 60_000);
  keys.modelLists = new UserRateLimit(1_000, 60_000);
  const pdf = { getPDFsForChat: jest.fn().mockResolvedValue([]) };
  const chat = new AiChatService(
    config,
    w.prisma,
    new AiUsageService(w.prisma),
    keys,
    new PlatformAiService(w.prisma, config),
    pdf as unknown as PDFService,
  );
  chat.limits = [new UserRateLimit(1_000, 60_000)];
  chat.findSources = () => Promise.resolve([]);
  const controller = new AiChatController(chat, w.prisma);
  const send = async (body: Partial<StreamMessageDto>) => {
    const sse = new FakeSse();
    await controller.stream(
      ids.owner,
      ids.chat,
      body,
      sse.req as unknown as Request,
      sse as unknown as Response,
    );
    return sse;
  };
  const month = () =>
    store.planUsage.find((r) => r.measure === 'messages')?.used ?? 0;
  return { w, store, chat, keys, send, month };
}

describe('the streamed chat keeps the month', () => {
  it('counts each question answered, and a regenerated answer', async () => {
    const t = chatSetup();
    await t.send({
      content: 'What did Noether prove in 1918?',
      provider: 'local',
    });
    expect(t.month()).toBe(1);
    const reply = t.store.messages.find((m) => m.role === 'assistant')!;
    await t.send({ regenerate_of: reply.id as string, provider: 'local' });
    expect(t.month()).toBe(2);
  });

  it('answers 402 over the limit without storing the question or calling a model', async () => {
    const t = chatSetup();
    t.store.planUsage.push({
      user_id: ids.owner,
      measure: 'messages',
      period: monthStart(),
      used: 10,
    });
    const before = t.store.messages.length;
    const error = (await t
      .send({ content: 'One more question.', provider: 'local' })
      .catch((e: unknown) => e)) as HttpException;
    expect(error.getStatus()).toBe(402);
    expect(error.getResponse()).toMatchObject({
      code: 'plan_limit',
      measure: 'messages',
      limit: 10,
      used: 10,
      plan: 'free',
    });
    expect(t.store.messages).toHaveLength(before);
    expect(t.store.usage).toHaveLength(0);
  });

  it('gives the count back when the question cannot be stored, or no model is asked', async () => {
    const t = chatSetup();
    t.w.mocks.message.create.mockRejectedValueOnce(
      new Error('the database is away'),
    );
    await expect(
      t.send({ content: 'Lost before storing.', provider: 'local' }),
    ).rejects.toThrow();
    expect(t.month()).toBe(0);
    (t.chat as unknown as { buildPrompt: () => Promise<never> }).buildPrompt =
      () => Promise.reject(new Error('no history'));
    const sse = await t.send({
      content: 'Lost before the model.',
      provider: 'local',
    });
    expect(sse.written.join('')).toContain('event: error');
    expect(t.month()).toBe(0);
  });

  it('does not count answers on the person’s own key against the month, and still records them', async () => {
    const t = chatSetup();
    t.store.planUsage.push({
      user_id: ids.owner,
      measure: 'messages',
      period: monthStart(),
      used: 10,
    });
    fake.mode = 'answer';
    await t.keys.save(ids.owner, 'compatible', GOOD_KEY, fake.url);
    const sse = await t.send({
      content: 'On my own key.',
      provider: 'compatible',
      model: 'fake-large',
    });
    expect(sse.written.join('')).toContain('event: done');
    expect(t.month()).toBe(10);
    expect(
      t.store.planUsage.find((r) => r.measure === 'messages_own_key')?.used,
    ).toBe(1);
  });

  it('counts a message in someone else’s chat against the person who sent it', async () => {
    const t = chatSetup();
    const sse = new FakeSse();
    await new AiChatController(t.chat, t.w.prisma).stream(
      ids.participant,
      ids.chat,
      { content: 'From a participant.', provider: 'local' },
      sse.req as unknown as Request,
      sse as unknown as Response,
    );
    expect(t.store.planUsage).toEqual([
      expect.objectContaining({
        user_id: ids.participant,
        measure: 'messages',
        used: 1,
      }),
    ]);
  });
});

describe('premium models on Axya’s keys', () => {
  it('lets only plans with premium models ask for the platform’s premium model', async () => {
    const w = world();
    const store = aiStore(w);
    const values: Record<string, string> = {
      NODE_ENV: 'test',
      AI_KEY_SECRET: SECRET,
      OPENAI_API_KEY: GOOD_KEY,
      OPENAI_BASE_URL: fake.url,
      OPENAI_CHAT_MODEL: 'fake-large',
      OPENAI_PREMIUM_CHAT_MODEL: 'fake-premium',
      AI_CHAT_PROVIDER: 'openai',
      AI_CHAT_LIVE_IN_DEV: 'true',
    };
    const config = {
      get: (name: string) => values[name],
    } as unknown as ConfigService;
    store.settings.push({ key: 'platform_ai', value: { enabled: true } });
    const chat = new AiChatService(
      config,
      w.prisma,
      new AiUsageService(w.prisma),
      new AiKeysService(w.prisma, config),
      new PlatformAiService(w.prisma, config),
      {
        getPDFsForChat: jest.fn().mockResolvedValue([]),
      } as unknown as PDFService,
    );
    chat.limits = [new UserRateLimit(1_000, 60_000)];
    chat.findSources = () => Promise.resolve([]);
    const controller = new AiChatController(chat, w.prisma);
    const send = async (model: string) => {
      const sse = new FakeSse();
      await controller.stream(
        ids.owner,
        ids.chat,
        { content: 'Which model answers?', provider: 'platform', model },
        sse.req as unknown as Request,
        sse as unknown as Response,
      );
      return sse;
    };
    fake.mode = 'answer';
    fake.requests.length = 0;
    const before = store.messages.length;
    const error = (await send('fake-premium').catch(
      (e: unknown) => e,
    )) as HttpException;
    expect(error.getStatus()).toBe(402);
    expect(error.getResponse()).toMatchObject({
      code: 'plan_limit',
      measure: 'premium_models',
      plan: 'free',
      upgrade: true,
    });
    expect(store.messages).toHaveLength(before);
    expect(fake.requests).toHaveLength(0);
    const standard = await send('anything-else');
    expect(standard.written.join('')).toContain('"model":"fake-large"');
    store.users.find((u) => u.id === ids.owner)!.subscription_tier = 'max';
    const premium = await send('fake-premium');
    expect(premium.written.join('')).toContain('"model":"fake-premium"');
  });
});

describe('the older POST /ai/chat keeps the month', () => {
  it('answers 402 over the limit and does not call the model', async () => {
    const w = world();
    const store = aiStore(w);
    store.planUsage.push({
      user_id: ids.participant,
      measure: 'messages',
      period: monthStart(),
      used: 10,
    });
    const streamChat = jest.fn();
    // The route answers only while Platform AI is on (ai.controller.spec.ts covers it off).
    w.mocks.platformSetting.findUnique.mockResolvedValue({
      value: { enabled: true },
    });
    const controller = new AIController(
      { streamChat } as unknown as AIService,
      { getPDFsForChat: jest.fn() } as unknown as PDFService,
      w.prisma,
    );
    const json = jest.fn();
    const status = jest.fn();
    const res = { status, json, headersSent: false } as unknown as Response;
    status.mockReturnValue(res);
    const before = process.env.OPENROUTER_API_KEY;
    process.env.OPENROUTER_API_KEY = 'sk-or-test';
    try {
      await controller.chat(
        ids.participant,
        { messages: [{ role: 'user', content: 'hi' }] },
        res,
      );
    } finally {
      if (before === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = before;
    }
    expect(status).toHaveBeenCalledWith(402);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'plan_limit', measure: 'messages' }),
    );
    expect(streamChat).not.toHaveBeenCalled();
  });
});

describe('uploads keep the plan', () => {
  const file = {
    fileName: 'noether-1918.pdf',
    fileType: 'application/pdf',
    chatId: ids.chat,
  };
  function storageSetup(tier = 'free') {
    const { w, service } = plans({ [ids.participant]: { tier } });
    const generate = jest.fn().mockResolvedValue({ uploadUrl: 'u' });
    const controller = new StorageController(
      { generatePresignedUploadUrl: generate } as unknown as StorageService,
      w.prisma,
      service,
    );
    return { controller, generate, service };
  }

  it('refuses a file over the plan’s size before issuing an address', async () => {
    const t = storageSetup();
    const body = await refusal(
      t.controller.generatePresignedUrl(ids.participant, {
        ...file,
        fileSize: 12 * MB,
      }),
    );
    expect(body).toMatchObject({
      measure: 'upload_bytes',
      limit: 10 * MB,
      requested: 12 * MB,
      upgrade: true,
    });
    expect(body.message).toBe(
      'This file is 12 MB, and the Free plan uploads files of up to 10 MB. Upgrade for larger files.',
    );
    expect(t.generate).not.toHaveBeenCalled();
  });

  it('refuses an upload with more files than the plan takes, and a burst a page did not declare', async () => {
    const t = storageSetup();
    const body = await refusal(
      t.controller.generatePresignedUrl(ids.participant, {
        ...file,
        fileSize: MB,
        batchSize: 3,
      }),
    );
    expect(body).toMatchObject({
      measure: 'files_per_upload',
      limit: 2,
      requested: 3,
    });
    expect(body.message).toBe(
      'The Free plan uploads up to 2 files at a time, and this upload has 3. Upload them in smaller groups, or upgrade for more.',
    );
    await t.controller.generatePresignedUrl(ids.participant, {
      ...file,
      fileSize: MB,
    });
    await t.controller.generatePresignedUrl(ids.participant, {
      ...file,
      fileSize: MB,
    });
    const burst = await refusal(
      t.controller.generatePresignedUrl(ids.participant, {
        ...file,
        fileSize: MB,
      }),
    );
    expect(burst).toMatchObject({
      measure: 'files_per_upload',
      retry_after: 60,
    });
    expect(t.generate).toHaveBeenCalledTimes(2);
    t.service.now = () => new Date(NOV.getTime() + 61_000);
    await t.controller.generatePresignedUrl(ids.participant, {
      ...file,
      fileSize: MB,
    });
    expect(t.generate).toHaveBeenCalledTimes(3);
  });

  it('holds an unlimited plan to the hard ceiling, without offering an upgrade', async () => {
    const t = storageSetup('ultra');
    const body = await refusal(
      t.controller.generatePresignedUrl(ids.participant, {
        ...file,
        fileSize: HARD_LIMITS.upload_bytes + 1,
      }),
    );
    expect(body).toMatchObject({ upgrade: false });
    expect(body.message).toContain('Axya stores files of up to 200 MB.');
  });

  it('refuses to record a PDF over the plan’s size, and counts the ones it records', async () => {
    const { w, service, store } = plans({
      [ids.participant]: { tier: 'free' },
    });
    const create = jest.fn().mockResolvedValue({ id: ids.pdf });
    // The size the bucket holds decides, not the one declared.
    const arrivedSize = jest.fn().mockResolvedValue(11 * MB);
    const controller = new PDFController(
      {
        createUploadedPDF: create,
        arrivedSize,
        ensureRoom: jest.fn(),
      } as unknown as PDFService,
      w.prisma,
      service,
    );
    const record = {
      chatId: ids.chat,
      fileName: 'a.pdf',
      s3Key: 'k',
      sourceType: 'upload' as const,
    };
    await refusal(
      controller.createPDF(ids.participant, { ...record, fileSize: MB }),
    );
    expect(create).not.toHaveBeenCalled();
    arrivedSize.mockResolvedValue(MB);
    await controller.createPDF(ids.participant, { ...record, fileSize: MB });
    expect(store.planUsage).toEqual([
      expect.objectContaining({ measure: 'files_uploaded', used: 1 }),
    ]);
  });
});

describe('reading a PDF longer than the plan allows', () => {
  it('keeps the file, reads the pages the plan allows, and says so', async () => {
    const { w, service, store } = plans({ [ids.owner]: { tier: 'free' } });
    store.planOverrides.push({
      user_id: ids.owner,
      limits: { upload_pages: 1 },
    });
    const db = new Proxy(w.prisma, {
      get: (target, key) =>
        key === '$transaction'
          ? (fn: (t: unknown) => Promise<unknown>) => fn(w.prisma)
          : (target as unknown as Record<string | symbol, unknown>)[key],
    });
    w.mocks.pDF.findUnique.mockResolvedValue({
      id: ids.pdf,
      s3_key: 'k',
      file_size: 1000,
      uploaded_by: ids.owner,
    });
    w.mocks.pDF.updateMany.mockResolvedValue({ count: 1 });
    w.mocks.pDF.update.mockResolvedValue({});
    w.mocks.pdfPage.createMany.mockResolvedValue({ count: 1 });
    w.mocks.pdfChunk.createMany.mockResolvedValue({ count: 1 });
    const storage = {
      downloadFile: jest
        .fn()
        .mockResolvedValue(
          readFileSync(
            join(__dirname, '../modules/pdf/fixtures/two-pages.pdf'),
          ),
        ),
    } as unknown as StorageService;
    const reading = new PdfReadingService(db, storage, service);
    reading.schedule(ids.pdf);
    await reading.settled(ids.pdf);
    const pages = firstArg<{ data: Array<{ page_number: number }> }>(
      w.mocks.pdfPage.createMany,
    ).data;
    expect(pages.map((p) => p.page_number)).toEqual([1]);
    const updates = w.mocks.pDF.update.mock.calls as Array<
      [{ data: Record<string, unknown> }]
    >;
    const ready = updates
      .map((c) => c[0].data)
      .find((d) => d.text_status === 'ready');
    expect(ready).toMatchObject({
      total_pages: 2,
      pages_read: 1,
      text_notice:
        'This PDF has 2 pages, and the Free plan reads up to 1 page of a PDF, so Axya read the first page. The file is kept: upgrade, then choose Retry to read all of it.',
    });
  }, 30_000);
});

describe('team members and shared chats', () => {
  const invites = () => ({
    createInvite: jest.fn().mockResolvedValue({ invite: {}, token: 't' }),
    acceptInvite: jest.fn(),
    listInvites: jest.fn(),
  });
  const gateway = {
    chat: jest.fn(),
    recheck: jest.fn(),
  } as unknown as LiveEvents;

  it('lets a project’s owner add people only on Max and above, naming the owner to an admin', async () => {
    const pro = plans({ [ids.owner]: { tier: 'pro' } });
    const sent = invites();
    const members = new ProjectMembersService(
      pro.w.prisma,
      sent as unknown as CollaborationInviteService,
      gateway,
      pro.service,
    );
    const own = await refusal(
      members.invite(ids.owner, {
        project_id: ids.project,
        email: 'gauss@example.org',
      }),
    );
    expect(own.message).toBe(
      'Adding team members comes with the Max and Ultra plans. Upgrade to add people to this project.',
    );
    const asked = await refusal(
      members.invite(ids.admin, {
        project_id: ids.project,
        email: 'gauss@example.org',
      }),
    );
    expect(asked.message).toBe(
      "Adding team members comes with the Max and Ultra plans. This project's owner, Emmy Noether, is on the Pro plan; ask them to upgrade.",
    );
    expect(sent.createInvite).not.toHaveBeenCalled();

    const max = plans({ [ids.owner]: { tier: 'max' } });
    const allowed = invites();
    await new ProjectMembersService(
      max.w.prisma,
      allowed as unknown as CollaborationInviteService,
      gateway,
      max.service,
    ).invite(ids.admin, {
      project_id: ids.project,
      email: 'gauss@example.org',
    });
    expect(allowed.createInvite).toHaveBeenCalled();
  });

  it('lets a chat’s owner share it only on Ultra', async () => {
    const max = plans({ [ids.owner]: { tier: 'max' } });
    const sent = invites();
    const participants = new ChatParticipantsService(
      max.w.prisma,
      sent as unknown as CollaborationInviteService,
      gateway,
      max.service,
    );
    const body = await refusal(
      participants.invite(ids.owner, {
        chat_id: ids.chat,
        email: 'gauss@example.org',
      }),
    );
    expect(body.message).toBe(
      'Sharing a chat and editing together comes with the Ultra plan. Upgrade to share this chat.',
    );
    expect(sent.createInvite).not.toHaveBeenCalled();
    const ultra = plans({ [ids.owner]: { tier: 'ultra' } });
    const allowed = invites();
    await new ChatParticipantsService(
      ultra.w.prisma,
      allowed as unknown as CollaborationInviteService,
      gateway,
      ultra.service,
    ).invite(ids.owner, { chat_id: ids.chat, email: 'gauss@example.org' });
    expect(allowed.createInvite).toHaveBeenCalled();
  });
});
