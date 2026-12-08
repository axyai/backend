import { HttpException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { Request, Response } from 'express';
import { AiChatController } from '../ai-chat.controller';
import {
  AiChatService,
  ChatFailure,
  type ChatRoute,
  type Meter,
  type Prompt,
} from '../ai-chat.service';
import { AiKeysService } from '../ai-keys.service';
import { AiUsageService } from '../ai-usage.service';
import { PlatformAiService } from '../platform-ai.service';
import { UserRateLimit } from '../ai-limits';
import { StreamMessageDto } from '../dto/ai-layer.dto';
import type { ModelInfo, ProviderId } from '../ai-providers';
import { sealSecret, sealingKey } from '../ai-secrets';
import type { PDFService } from '../../modules/pdf/pdf.service';
import type { LiveEvents } from '../../yjs/live-events.service';
import {
  aiStore,
  ids,
  pipeErrors,
  world,
} from '../../common/access/fake-prisma.testing-spec';
import { FakeSse } from '../fake-provider.testing-spec';
import {
  FINAL_INSTRUCTIONS,
  checkSupport,
  fitDrafts,
  fusionBlock,
  fusionForModel,
  parseClaims,
  readFusion,
  renderDraft,
  withFusion,
  type FusionRecord,
} from './fusion-format';
import {
  checkLineup,
  defaultLineup,
  type FusionCandidate,
} from './fusion-models';
import { FusionService } from './fusion.service';
import { fusionRelay } from './fusion-live';
import { localDraft, localFusedAnswer } from './fusion-local';

const SECRET = 'a-test-secret-for-sealing-keys-0123456789';

const model = (
  id: string,
  name: string,
  suggested: ModelInfo['suggested'] = undefined,
  contextTokens = 200_000,
): ModelInfo => ({
  id,
  name,
  contextTokens,
  maxOutputTokens: 32_000,
  tools: true,
  ...(suggested ? { suggested } : {}),
});

const MODELS: Partial<Record<ProviderId, ModelInfo[]>> = {
  anthropic: [
    model('claude-opus-5-5', 'Claude Opus 5.5', 'flagship'),
    model('claude-haiku-5-5', 'Claude Haiku 5.5', 'fast'),
  ],
  openai: [
    model('gpt-6-astra', 'GPT-6 Astra', 'flagship'),
    model('gpt-6-luna', 'GPT-6 Luna', 'fast'),
  ],
  gemini: [
    model('gemini-3-pro', 'Gemini 3 Pro', 'flagship'),
    model('gemini-3-flash', 'Gemini 3 Flash', 'fast'),
  ],
};

type Behaviour =
  | { kind: 'answer'; text: string }
  | { kind: 'fail' }
  | { kind: 'stall' }
  | { kind: 'refuse' }
  | { kind: 'slow-words'; text: string };

function setup(env: Record<string, string> = {}) {
  const w = world();
  const store = aiStore(w);
  const values: Record<string, string> = {
    NODE_ENV: 'test',
    AI_KEY_SECRET: SECRET,
    ...env,
  };
  const config = {
    get: (name: string) => values[name],
  } as unknown as ConfigService;
  const pdf = {
    getPDFsForChat: jest.fn().mockResolvedValue([]),
    getParsedMarkdown: jest.fn().mockResolvedValue(null),
    extractPDFText: jest.fn(),
  };
  const keys = new AiKeysService(w.prisma, config);
  const usage = new AiUsageService(w.prisma);
  const platform = new PlatformAiService(w.prisma, config);
  const chat = new AiChatService(
    config,
    w.prisma,
    usage,
    keys,
    platform,
    pdf as unknown as PDFService,
  );
  chat.limits = [new UserRateLimit(1_000, 60_000)];
  chat.findSources = jest.fn().mockResolvedValue([]);
  chat.loadPanels = () => Promise.resolve([]);
  const fusion = new FusionService(config, chat, keys, platform, usage);
  const controller = new AiChatController(
    chat,
    w.prisma,
    undefined,
    undefined,
    fusion,
  );
  const send = async (
    userId: string,
    body: Partial<StreamMessageDto>,
    sse = new FakeSse(),
  ) => {
    await controller.stream(
      userId,
      ids.chat,
      body,
      sse.req as unknown as Request,
      sse as unknown as Response,
    );
    return sse;
  };
  const plan = (tier: string) => {
    store.users.find((u) => u.id === ids.owner)!.subscription_tier = tier;
  };
  /** Keys for these providers, sealed as the server stores them, and their model lists without a network call. */
  const ownKeys = (...providers: ProviderId[]) => {
    for (const provider of providers)
      store.keys.push({
        id: `key-${provider}`,
        user_id: ids.owner,
        provider,
        sealed_key: sealSecret(`sk-test-${provider}`, sealingKey(SECRET)!),
        last4: 'test',
        base_url: null,
        created_at: new Date(),
        last_used_at: null,
      });
    jest.spyOn(keys, 'modelsFor').mockImplementation((_user, provider) => {
      const list = MODELS[provider];
      return list
        ? Promise.resolve(list)
        : Promise.reject(new Error('no models'));
    });
  };
  /** What each model does when called, by model id; the final model is told apart by its instructions. */
  const behaviour: Record<string, Behaviour> = {};
  let writerText = '';
  const calls: { route: ChatRoute; prompt: Prompt; signal: AbortSignal }[] = [];
  fusion.callModel = jest.fn(
    async (
      route: ChatRoute,
      prompt: Prompt,
      onText: (delta: string) => void,
      signal: AbortSignal,
      meter: Meter,
    ) => {
      calls.push({ route, prompt, signal });
      const final = prompt.system.includes(FINAL_INSTRUCTIONS.slice(0, 60));
      const act: Behaviour = final
        ? { kind: 'answer', text: writerText }
        : (behaviour[route.model] ?? { kind: 'answer', text: '1. A claim.' });
      meter.requests += 1;
      meter.inputTokens += 100;
      if (act.kind === 'fail')
        throw Object.assign(new Error('internal-provider-detail'), {
          status: 500,
        });
      if (act.kind === 'refuse')
        throw new ChatFailure(
          'The model declined to answer this request.',
          'refusal',
          false,
        );
      if (act.kind === 'stall')
        await new Promise<void>((resolve) => {
          if (signal.aborted) return resolve();
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
      if (signal.aborted)
        throw Object.assign(new Error('Request was aborted.'), {
          name: 'AbortError',
        });
      if (act.kind === 'answer' || act.kind === 'slow-words') {
        const words = act.text.match(/\S+\s*|\s+/g) ?? [];
        for (const word of words) {
          if (signal.aborted)
            throw Object.assign(new Error('Request was aborted.'), {
              name: 'AbortError',
            });
          onText(word);
          await new Promise((resolve) =>
            setTimeout(resolve, act.kind === 'slow-words' ? 20 : 0),
          );
        }
        meter.outputTokens += words.length;
      }
    },
  ) as FusionService['callModel'];
  return {
    w,
    store,
    keys,
    chat,
    fusion,
    controller,
    send,
    plan,
    ownKeys,
    behaviour,
    calls,
    setWriter: (text: string) => (writerText = text),
  };
}

const assistantRows = (store: ReturnType<typeof aiStore>) =>
  store.messages.filter((m) => m.role === 'assistant');
const lineupOf = (...refs: [string, string][]) => ({
  drafters: refs.map(([provider, m]) => ({ provider, model: m })),
  writer: { provider: refs[0][0], model: refs[0][1] },
});
const THREE = lineupOf(
  ['anthropic', 'claude-opus-5-5'],
  ['openai', 'gpt-6-astra'],
  ['gemini', 'gemini-3-pro'],
);

const DRAFT_A =
  'Here it is.\n\n1. The series converges [Source 1].\n2. Its sum is $\\ln 2$.\n3. It converges only conditionally.';
const DRAFT_B = '1. It converges.\n2. The sum is $\\ln 2$.';
const DRAFT_C = '1. It converges [Source 2].\n2. The sum is $\\ln 3$.';
const WRITER = [
  'It converges. [Support: A1, B1, C1]',
  'The sum is $\\ln 2$ [Source 1]. [Support: A2, B2, C9]',
  'Only conditionally. [Support: Z1]',
  'A remark of my own. [Support: none]',
  '',
  '```disagreement',
  'On: the value of the sum',
  'A2, B2: It is $\\ln 2$.',
  'C2, C7: It is $\\ln 3$.',
  'Sided with: A2, B2, B9',
  'Why: the Taylor series of $\\ln(1+x)$ at $x = 1$.',
  '```',
].join('\n');

describe('the fusion format', () => {
  it('reads a draft’s numbered claims in order, with continuation lines and code', () => {
    const claims = parseClaims(
      'Intro line.\n\n1. First claim\n   carried on.\n2) Second claim.\n\n   ```\n   code\n   ```\n\nA closing line.\n\n5. Third, numbered oddly.',
    );
    expect(claims.map((c) => c.n)).toEqual([1, 2, 3]);
    expect(claims[0].text).toBe('First claim\ncarried on.');
    expect(claims[1].text).toContain('code');
    expect(claims[2].text).toBe('Third, numbered oddly.');
  });

  it('numbers paragraphs when a draft has no list', () => {
    expect(
      parseClaims('One paragraph.\n\nAnother one.').map((c) => c.text),
    ).toEqual(['One paragraph.', 'Another one.']);
  });

  it('shares the final model’s budget fairly between drafts', () => {
    const long = (label: 'A' | 'B' | 'C', n: number) => ({
      label,
      modelName: label,
      claims: Array.from({ length: n }, (_, i) => ({
        n: i + 1,
        text: `${label} claim ${i + 1} `.repeat(30),
      })),
    });
    const drafts = [long('A', 2), long('B', 30), long('C', 30)];
    const fitted = fitDrafts(drafts, 3_000);
    expect(fitted[0].trimmed).toBe(false);
    expect(fitted[0].offered).toBe(2);
    // The two long drafts are cut alike: neither kept whole, neither cut to nothing.
    expect(fitted[1].trimmed && fitted[2].trimmed).toBe(true);
    expect(fitted[1].offered).toBeGreaterThan(3);
    expect(Math.abs(fitted[1].offered - fitted[2].offered)).toBeLessThanOrEqual(
      1,
    );
    expect(fitted[1].text).toContain('was left out to fit');
    expect(renderDraft(drafts[0]).text).toContain('A1. A claim 1');
  });

  it('checks support marks and disagreement sides against the claims given', () => {
    const check = checkSupport(WRITER, { A: 3, B: 2, C: 2 });
    expect(check.text).toContain('[Support: A1, B1, C1]');
    expect(check.text).toContain('[Support: A2, B2]');
    expect(check.text).toContain('[Support: ?]');
    expect(check.text).toContain('[Support: none]');
    expect(check.text).toContain('C2: It is $\\ln 3$.');
    expect(check.text).toContain('Sided with: A2, B2');
    expect(check).toMatchObject({
      checked: 14,
      dropped: 4,
      unverifiable: 1,
      own: 1,
      marks: 4,
    });
  });

  it('stores the record in one fence that a draft’s own code fence cannot end, and reads it back', () => {
    const record: FusionRecord = {
      v: 1,
      source: 'own',
      mode: 'fused',
      note: null,
      writer: {
        provider: 'anthropic',
        provider_name: 'Anthropic',
        model: 'claude-opus-5-5',
        name: 'Claude Opus 5.5',
      },
      drafts: [
        {
          label: 'A',
          provider: 'anthropic',
          provider_name: 'Anthropic',
          model: 'm',
          name: 'M',
          status: 'complete',
          note: null,
          text: 'See:\n```python\nprint(1)\n```\n'.repeat(3),
          cut: false,
          claims: ['x'],
          offered: 1,
          input_tokens: 1,
          output_tokens: 1,
          start_ms: 0,
          end_ms: 10,
        },
      ],
      support: { checked: 0, dropped: 0, unverifiable: 0, own: 0, marks: 0 },
      calls: 2,
      input_tokens: 2,
      output_tokens: 2,
      final_start_ms: 10,
      final_end_ms: 20,
    };
    const content = withFusion('The answer.', record);
    expect(content.startsWith('The answer.\n\n```fusion\n')).toBe(true);
    expect(content.match(/```/g)).toHaveLength(2);
    expect(readFusion(content)).toEqual(record);
    expect(fusionForModel(`${content}\n`)).toBe('The answer.');
    const big = {
      ...record,
      drafts: Array.from({ length: 4 }, (_, i) => ({
        ...record.drafts[0],
        label: 'ABCD'[i] as 'A',
        text: 'x'.repeat(40_000),
      })),
    };
    expect(fusionBlock(big).length).toBeLessThan(62_000);
  });

  it('reads a fused reply for the next question without its block, marks, or fences', () => {
    const text = withFusion(checkSupport(WRITER, { A: 3, B: 2, C: 2 }).text, {
      v: 1,
      source: 'local',
      mode: 'fused',
      note: null,
      writer: {
        provider: 'local',
        provider_name: 'Local',
        model: 'w',
        name: 'W',
      },
      drafts: [],
      support: { checked: 0, dropped: 0, unverifiable: 0, own: 0, marks: 0 },
      calls: 1,
      input_tokens: 0,
      output_tokens: 0,
      final_start_ms: null,
      final_end_ms: null,
    });
    const read = fusionForModel(text);
    expect(read).not.toContain('[Support');
    expect(read).not.toContain('```');
    expect(read).toContain('The models disagreed. On: the value of the sum');
  });
});

describe('the lineup', () => {
  const c = (
    provider: string,
    m: string,
    maker: string,
    suggested: FusionCandidate['suggested'] = null,
  ): FusionCandidate => ({
    provider,
    provider_name: provider,
    model: m,
    name: m,
    context_tokens: null,
    maker,
    suggested,
  });
  it('starts with the flagship of up to three different providers', () => {
    const lineup = defaultLineup([
      c('anthropic', 'opus', 'anthropic', 'flagship'),
      c('anthropic', 'haiku', 'anthropic', 'fast'),
      c('openai', 'astra', 'openai', 'flagship'),
      c('gemini', 'pro', 'gemini', 'flagship'),
      c('xai', 'grok', 'xai', 'flagship'),
    ]);
    expect(lineup?.drafters.map((d) => d.model)).toEqual([
      'opus',
      'astra',
      'pro',
    ]);
    expect(lineup?.writer.model).toBe('opus');
  });
  it('uses one provider’s flagship and fast model when there is only one', () => {
    expect(
      defaultLineup([
        c('platform', 'opus', 'anthropic', 'flagship'),
        c('platform', 'sonnet', 'anthropic'),
        c('platform', 'haiku', 'anthropic', 'fast'),
      ])?.drafters.map((d) => d.model),
    ).toEqual(['opus', 'haiku']);
  });
  it('refuses a model it was not offered, a model twice, and mixed sources', () => {
    const offered = [
      c('anthropic', 'opus', 'anthropic'),
      c('openai', 'astra', 'openai'),
      c('local', 'p', 'local'),
    ];
    expect(
      checkLineup(offered, lineupOf(['anthropic', 'opus'], ['openai', 'nope'])),
    ).toMatchObject({ ok: false });
    expect(
      checkLineup(
        offered,
        lineupOf(['anthropic', 'opus'], ['anthropic', 'opus']),
      ),
    ).toMatchObject({
      ok: false,
      message: 'Each drafting model can take part once.',
    });
    expect(
      checkLineup(offered, lineupOf(['anthropic', 'opus'], ['local', 'p'])),
    ).toMatchObject({ ok: false });
    expect(
      checkLineup(
        offered,
        lineupOf(['anthropic', 'opus'], ['openai', 'astra']),
      ),
    ).toMatchObject({ ok: true });
  });
  it('checks the request’s shape in one sentence', async () => {
    expect(
      await pipeErrors(StreamMessageDto, {
        content: 'hi',
        fusion: { drafters: [{ provider: 'openai', model: 'x' }] },
      }),
    ).toEqual([
      'Fusion takes 2 to 4 drafting models and one model to write the answer, each named by its provider and model.',
    ]);
    expect(
      await pipeErrors(StreamMessageDto, { content: 'hi', fusion: {} }),
    ).toEqual([]);
  });
});

describe('who can use Fusion', () => {
  it('refuses a plan without it with 402 plan_limit, naming the measure, and stores nothing', async () => {
    const t = setup();
    t.plan('pro');
    t.ownKeys('anthropic', 'openai');
    const before = t.store.messages.length;
    const error = await t
      .send(ids.owner, { content: 'Fuse this.', fusion: {} })
      .then(
        () => null,
        (e: unknown) => e as HttpException,
      );
    expect(error?.getStatus()).toBe(402);
    expect(error?.getResponse()).toMatchObject({
      code: 'plan_limit',
      measure: 'fusion_models',
      plan: 'pro',
      upgrade: true,
      message:
        'Fusion models come with the Ultra plan. Upgrade to use it, or choose a single model.',
    });
    expect(t.store.messages).toHaveLength(before);
    expect(await t.fusion.options(ids.owner)).toMatchObject({
      entitled: false,
      available: false,
      reason: 'plan',
      message: 'Fusion comes with the Ultra plan.',
      plans: 'Ultra',
    });
  });

  it('on one’s own keys, needs two providers whose keys work', async () => {
    const t = setup({ NODE_ENV: 'production' });
    t.plan('ultra');
    t.ownKeys('anthropic', 'mistral');
    const one = await t.fusion.options(ids.owner);
    expect(one).toMatchObject({
      entitled: true,
      available: false,
      reason: 'keys',
    });
    expect(one.message).toContain('only Anthropic does');
    const u = setup({ NODE_ENV: 'production' });
    u.plan('ultra');
    u.ownKeys('anthropic', 'openai');
    const two = await u.fusion.options(ids.owner);
    expect(two).toMatchObject({
      available: true,
      source: 'own',
      calls: 3,
      lineup: {
        drafters: [
          { provider: 'anthropic', model: 'claude-opus-5-5' },
          { provider: 'openai', model: 'gpt-6-astra' },
        ],
        writer: { model: 'claude-opus-5-5' },
      },
    });
  });

  it('offers the local test model’s personas while developing, written up by the local test model', async () => {
    const t = setup();
    t.plan('ultra');
    expect(await t.fusion.options(ids.owner)).toMatchObject({
      available: true,
      source: 'local',
      calls: 4,
      lineup: {
        drafters: [
          { model: 'local-fusion-careful' },
          { model: 'local-fusion-brief' },
          { model: 'local-fusion-skeptic' },
        ],
        writer: { model: 'local-test-model' },
      },
    });
  });
});

describe('a fusion with providers faked', () => {
  const ready = () => {
    const t = setup();
    t.plan('ultra');
    t.ownKeys('anthropic', 'openai', 'gemini');
    t.behaviour['claude-opus-5-5'] = { kind: 'answer', text: DRAFT_A };
    t.behaviour['gpt-6-astra'] = { kind: 'answer', text: DRAFT_B };
    t.behaviour['gemini-3-pro'] = { kind: 'answer', text: DRAFT_C };
    t.setWriter(WRITER);
    return t;
  };

  it('drafts in parallel, fuses, checks the marks, and stores one message with its comparison', async () => {
    const t = ready();
    let started = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const inner = t.fusion.callModel;
    t.fusion.callModel = async (route, prompt, onText, signal, meter) => {
      if (!prompt.system.includes(FINAL_INSTRUCTIONS.slice(0, 60))) {
        started += 1;
        if (started === 3) release();
        await Promise.race([
          gate,
          new Promise((_, reject) =>
            setTimeout(
              () => reject(new Error('the drafts ran one after another')),
              2_000,
            ),
          ),
        ]);
      }
      return inner(route, prompt, onText, signal, meter);
    };
    t.chat.findSources = jest.fn().mockResolvedValue(
      [1, 2].map((n) => ({
        label: `Source ${n}`,
        kind: 'passage',
        pdfId: ids.pdf,
        fileName: 'series.pdf',
        page: n,
        text: `Passage ${n}.`,
        start: 0,
        end: 10,
        score: 0.5,
        highlightId: null,
      })),
    );
    const sse = await t.send(ids.owner, {
      content: 'Does the alternating harmonic series converge?',
      fusion: THREE,
    });
    const events = sse.events();
    const types = events.map((e) => e.event);
    expect(types.slice(0, 3)).toEqual(['meta', 'sources', 'fusion']);
    expect(types.filter((type) => type === 'draft_end')).toHaveLength(3);
    expect(types.indexOf('fusing')).toBeGreaterThan(
      types.lastIndexOf('draft_end'),
    );
    expect(types.slice(-2)).toEqual(['usage', 'done']);
    // Sources are offered once for the question, not once per model.
    expect(t.chat.findSources).toHaveBeenCalledTimes(1);
    expect(events.find((e) => e.event === 'fusion')?.data).toMatchObject({
      calls: 4,
      drafts: [
        { label: 'A', model_name: 'Claude Opus 5.5', status: 'running' },
        { label: 'B' },
        { label: 'C' },
      ],
    });
    const stored = assistantRows(t.store)[0];
    expect(stored).toMatchObject({
      model: 'claude-opus-5-5',
      provider: 'anthropic',
      status: 'complete',
      key_source: 'own',
    });
    const record = readFusion(stored.content as string)!;
    expect(record).toMatchObject({
      mode: 'fused',
      calls: 4,
      support: { checked: 14, dropped: 4, unverifiable: 1, own: 1 },
    });
    expect(
      record.drafts.map((d) => [d.label, d.status, d.claims.length, d.offered]),
    ).toEqual([
      ['A', 'complete', 3, 3],
      ['B', 'complete', 2, 2],
      ['C', 'complete', 2, 2],
    ]);
    expect(stored.content).toContain('[Support: A2, B2]\n');
    // Citations are read from the fused answer only: Source 2 is cited by a draft, never by the answer.
    const createMany = t.w.mocks.messageSource.createMany as jest.Mock<
      unknown,
      [{ data: { label: string }[] }]
    >;
    const cited = createMany.mock.calls[0][0].data.map((row) => row.label);
    expect(cited).toEqual(['Source 1']);
    // The final model was given each draft by letter and model, its claims numbered, and never told which to prefer.
    const finalPrompt = t.calls.find((call) =>
      call.prompt.system.includes(FINAL_INSTRUCTIONS.slice(0, 60)),
    )!.prompt;
    const last = finalPrompt.messages[finalPrompt.messages.length - 1].content;
    expect(last).toContain('### Draft A (Claude Opus 5.5)');
    expect(last).toContain('C2. The sum is $\\ln 3$.');
  });

  it('counts one message for the person, every call against the limits, and records each call', async () => {
    const t = ready();
    t.chat.limits = [new UserRateLimit(5, 60_000)];
    await t.send(ids.owner, { content: 'First.', fusion: THREE });
    expect(
      t.store.planUsage.find((row) => row.measure === 'messages_own_key')?.used,
    ).toBe(1);
    expect(
      t.store.usage.map((row) => [row.model, row.key_source, row.requests]),
    ).toEqual(
      expect.arrayContaining([
        ['claude-opus-5-5', 'own', 1],
        ['gpt-6-astra', 'own', 1],
        ['gemini-3-pro', 'own', 1],
      ]),
    );
    expect(t.store.usage).toHaveLength(4);
    const stored = assistantRows(t.store)[0];
    expect(stored.prompt_tokens).toBe(400);
    // Four calls of five a minute are used: a second fusion of four is refused before anything is stored.
    const error = await t
      .send(ids.owner, { content: 'Second.', fusion: THREE })
      .then(
        () => null,
        (e: unknown) => e as HttpException,
      );
    expect(error?.getStatus()).toBe(429);
    expect(
      t.store.messages.filter((m) => m.content === 'Second.'),
    ).toHaveLength(0);
  });

  it('leaves out a draft that fails, and one that refuses, naming each, and fuses the rest', async () => {
    const t = ready();
    t.behaviour['gpt-6-astra'] = { kind: 'fail' };
    t.behaviour['claude-haiku-5-5'] = { kind: 'refuse' };
    const sse = await t.send(ids.owner, {
      content: 'Q',
      fusion: lineupOf(
        ['anthropic', 'claude-opus-5-5'],
        ['openai', 'gpt-6-astra'],
        ['gemini', 'gemini-3-pro'],
        ['anthropic', 'claude-haiku-5-5'],
      ),
    });
    const ends = sse
      .events()
      .filter((e) => e.event === 'draft_end')
      .map((e) => e.data);
    expect(ends.find((e) => e.label === 'B')).toMatchObject({
      status: 'failed',
      message: 'OpenAI is having problems right now. Try again in a moment.',
    });
    expect(JSON.stringify(sse.events())).not.toContain(
      'internal-provider-detail',
    );
    const record = readFusion(assistantRows(t.store)[0].content as string)!;
    expect(record.mode).toBe('fused');
    expect(record.drafts.find((d) => d.label === 'B')).toMatchObject({
      status: 'failed',
      offered: 0,
    });
    const u = ready();
    u.behaviour['gemini-3-pro'] = { kind: 'refuse' };
    const refused = await u.send(ids.owner, { content: 'Q', fusion: THREE });
    expect(
      refused
        .events()
        .find((e) => e.event === 'draft_end' && e.data.label === 'C')?.data,
    ).toMatchObject({
      status: 'failed',
      message: 'The model declined to answer this request.',
    });
  });

  it('leaves out a draft that is too slow, within its own time limit', async () => {
    const t = ready();
    t.fusion.draftTimeoutMs = 80;
    t.behaviour['gemini-3-pro'] = { kind: 'stall' };
    const sse = await t.send(ids.owner, { content: 'Q', fusion: THREE });
    expect(
      sse.events().find((e) => e.event === 'draft_end' && e.data.label === 'C')
        ?.data,
    ).toMatchObject({
      status: 'timeout',
      message: 'Gemini 3 Pro took longer than 1 second, so it was left out.',
    });
    const stalled = t.calls.find(
      (call) => call.route.model === 'gemini-3-pro',
    )!;
    expect(stalled.signal.aborted).toBe(true);
    expect(readFusion(assistantRows(t.store)[0].content as string)?.mode).toBe(
      'fused',
    );
  });

  it('with one draft left, answers with that draft and says plainly why it is not a fusion', async () => {
    const t = ready();
    t.behaviour['claude-opus-5-5'] = { kind: 'fail' };
    t.behaviour['gemini-3-pro'] = { kind: 'refuse' };
    const sse = await t.send(ids.owner, { content: 'Q', fusion: THREE });
    const fusing = sse.events().find((e) => e.event === 'fusing')!.data;
    expect(fusing).toMatchObject({ mode: 'single', drafts: ['B'] });
    expect(fusing.message).toBe(
      'Only GPT-6 Astra finished a draft (Claude Opus 5.5 failed and Gemini 3 Pro failed), so this is its answer alone, not a fusion.',
    );
    const stored = assistantRows(t.store)[0];
    expect(stored).toMatchObject({ model: 'gpt-6-astra', provider: 'openai' });
    expect((stored.content as string).startsWith(DRAFT_B)).toBe(true);
    // No final model was called.
    expect(
      t.calls.some((call) =>
        call.prompt.system.includes(FINAL_INSTRUCTIONS.slice(0, 60)),
      ),
    ).toBe(false);
  });

  it('fails plainly when no draft finishes, storing nothing', async () => {
    const t = ready();
    for (const id of ['claude-opus-5-5', 'gpt-6-astra', 'gemini-3-pro'])
      t.behaviour[id] = { kind: 'fail' };
    const sse = await t.send(ids.owner, { content: 'Q', fusion: THREE });
    const error = sse.events().at(-1)!;
    expect(error.event).toBe('error');
    expect(error.data.message).toContain(
      'None of the drafting models finished',
    );
    expect(assistantRows(t.store)).toHaveLength(0);
  });

  it('fits each drafting model’s own context: a small one sees less of the conversation, one too small is left out', async () => {
    const t = ready();
    MODELS.openai = [model('gpt-6-astra', 'GPT-6 Astra', 'flagship', 20_000)];
    MODELS.gemini = [model('gemini-3-pro', 'Gemini 3 Pro', 'flagship', 1_500)];
    try {
      for (let i = 0; i < 20; i++)
        t.store.messages.push({
          id: `00000000-0000-4000-8000-1000000000${String(i).padStart(2, '0')}`,
          chat_id: ids.chat,
          user_id: ids.owner,
          role: i % 2 ? 'assistant' : 'user',
          content: `Earlier ${i} `.repeat(500),
          parent_message_id: null,
          status: 'complete',
          client_message_id: null,
          created_at: new Date(Date.parse('2026-10-01T00:00:00Z') + i * 1000),
        });
      const sse = await t.send(ids.owner, { content: 'Q', fusion: THREE });
      const announced = sse.events().find((e) => e.event === 'fusion')!
        .data as {
        drafts: { label: string; status: string; note: string | null }[];
      };
      expect(announced.drafts[1].note).toMatch(
        /^It saw the last \d+ of 22 messages, as many as fit its context\.$/,
      );
      expect(announced.drafts[2]).toMatchObject({
        status: 'left_out',
        note: 'Gemini 3 Pro reads 1,500 tokens at once, too few for this question with its papers, so it was left out.',
      });
      expect(t.calls.some((call) => call.route.model === 'gemini-3-pro')).toBe(
        false,
      );
      expect(sse.events().find((e) => e.event === 'fusion')!.data.calls).toBe(
        3,
      );
    } finally {
      MODELS.openai = [
        model('gpt-6-astra', 'GPT-6 Astra', 'flagship'),
        model('gpt-6-luna', 'GPT-6 Luna', 'fast'),
      ];
      MODELS.gemini = [
        model('gemini-3-pro', 'Gemini 3 Pro', 'flagship'),
        model('gemini-3-flash', 'Gemini 3 Flash', 'fast'),
      ];
    }
  });

  it('Stop ends every running call and keeps the drafts that arrived', async () => {
    const t = ready();
    for (const id of ['claude-opus-5-5', 'gpt-6-astra', 'gemini-3-pro'])
      t.behaviour[id] = {
        kind: 'slow-words',
        text: '1. One two three four five six seven eight nine ten eleven twelve.',
      };
    const sse = new FakeSse();
    let drafts = 0;
    sse.on('wrote', (text: string) => {
      if (text.startsWith('event: draft\n') && ++drafts === 4)
        setImmediate(() => sse.hangUp());
    });
    await t.send(ids.owner, { content: 'Q', fusion: THREE }, sse);
    expect(
      t.calls
        .filter(
          (call) =>
            !call.prompt.system.includes(FINAL_INSTRUCTIONS.slice(0, 60)),
        )
        .every((call) => call.signal.aborted),
    ).toBe(true);
    expect(
      sse.events().some((e) => e.event === 'done' || e.event === 'error'),
    ).toBe(false);
    const stored = assistantRows(t.store)[0];
    expect(stored.status).toBe('stopped');
    const record = readFusion(stored.content as string)!;
    expect(record).toMatchObject({
      mode: 'none',
      note: 'Stopped while the models were drafting.',
    });
    expect(record.drafts.every((d) => d.status === 'stopped')).toBe(true);
    expect(record.drafts.some((d) => d.text.length > 0)).toBe(true);
  });

  it('keeps the stored form across a reload, and the next question reads the answer without it', async () => {
    const t = ready();
    await t.send(ids.owner, { content: 'Q', fusion: THREE });
    const stored = assistantRows(t.store)[0];
    const record = readFusion(stored.content as string)!;
    expect(record.drafts[0].text).toBe(DRAFT_A);
    expect(record.drafts[2].claims).toEqual([
      'It converges [Source 2].',
      'The sum is $\\ln 3$.',
    ]);
    const context = await t.chat.gatherContext({
      userId: ids.owner,
      chatId: ids.chat,
      route: {} as ChatRoute,
      question: {
        id: 'next',
        content: 'Next?',
        created_at: new Date('2030-01-01'),
      },
      parentMessageId: null,
      regenerateOf: null,
    });
    const reply = context.history.find((turn) => turn.role === 'assistant')!;
    expect(reply.content).toContain('It converges.');
    expect(reply.content).not.toMatch(/```|\[Support/);
  });

  it('regenerates with the same models as a sibling of the reply', async () => {
    const t = ready();
    await t.send(ids.owner, { content: 'Q', fusion: THREE });
    const first = assistantRows(t.store)[0];
    await t.send(ids.owner, {
      regenerate_of: first.id as string,
      fusion: THREE,
    });
    const second = assistantRows(t.store)[1];
    expect(second.parent_message_id).toBe(first.parent_message_id);
    expect(readFusion(second.content as string)?.mode).toBe('fused');
  });
});

describe('a fusion on the local test model', () => {
  const local = () => {
    const t = setup();
    t.plan('ultra');
    return t;
  };

  it('[fusion-split]: one draft disagrees on a step, and a mark naming a missing claim is dropped', async () => {
    const t = local();
    await t.send(ids.owner, {
      content: 'Explain this series [fusion-split]',
      fusion: {},
    });
    const stored = assistantRows(t.store)[0];
    expect(stored).toMatchObject({
      model: 'local-test-model',
      provider: 'local',
      key_source: 'local',
      status: 'complete',
    });
    const record = readFusion(stored.content as string)!;
    expect(record.mode).toBe('fused');
    expect(record.support.dropped).toBe(1);
    expect(stored.content).toContain('```disagreement');
    expect(stored.content).toContain('Sided with: A5, B4');
    expect(
      t.store.planUsage.find((row) => row.measure === 'messages')?.used,
    ).toBe(1);
    expect(t.store.usage).toHaveLength(4);
  }, 20_000);

  it('[fusion-agree]: every step is supported by all three drafts', async () => {
    const t = local();
    await t.send(ids.owner, {
      content: 'Explain this series [fusion-agree]',
      fusion: {},
    });
    const content = assistantRows(t.store)[0].content as string;
    expect(readFusion(content)?.support).toMatchObject({
      dropped: 0,
      unverifiable: 0,
    });
    expect(content).toContain('[Support: A1, B1, C1]');
    expect(content).not.toContain('```disagreement');
  }, 20_000);

  it('[fusion-fail]: one draft fails, one stalls past its limit, and the one left answers alone', async () => {
    const t = local();
    t.fusion.localTimeoutMs = 3_000;
    const sse = await t.send(ids.owner, {
      content: 'Explain this series [fusion-fail]',
      fusion: {},
    });
    const ends = sse
      .events()
      .filter((e) => e.event === 'draft_end')
      .map((e) => [e.data.label, e.data.status]);
    expect(ends).toEqual(
      expect.arrayContaining([
        ['A', 'complete'],
        ['B', 'failed'],
        ['C', 'timeout'],
      ]),
    );
    expect(sse.events().find((e) => e.event === 'fusing')?.data).toMatchObject({
      mode: 'single',
      drafts: ['A'],
    });
    expect(readFusion(assistantRows(t.store)[0].content as string)?.mode).toBe(
      'single',
    );
  }, 20_000);

  it('drafts honestly about any other question', () => {
    expect(
      localDraft('local-fusion-careful', {
        question: 'What is a ring?',
        historyCount: 1,
        pdfCount: 0,
        sourceCount: 0,
      }),
    ).toContain('1. You asked: "What is a ring?".');
    expect(
      localFusedAnswer(
        'What is a ring?',
        [
          { label: 'A', persona: 'local-fusion-careful', offered: 4 },
          { label: 'B', persona: 'local-fusion-brief', offered: 2 },
        ],
        0,
      ),
    ).toContain('[Support: A2, B2]');
  });
});

describe('the fusion on the live connection', () => {
  it('tells the others in the chat about each lane, its text with offsets, and the final model', () => {
    const sent: Record<string, unknown>[] = [];
    const live = {
      chat: (_chat: string, event: Record<string, unknown>) => sent.push(event),
    } as unknown as LiveEvents;
    const relay = fusionRelay(live, ids.chat, 'conn-1');
    relay.event({ type: 'meta', user_message_id: 'q1' });
    relay.event({
      type: 'fusion',
      source: 'own',
      drafts: [{ label: 'A' }],
      writer: {},
      calls: 2,
    });
    relay.event({ type: 'draft', label: 'A', delta: 'Hello ' });
    relay.event({ type: 'draft', label: 'A', delta: 'world' });
    relay.event({
      type: 'draft_end',
      label: 'A',
      status: 'complete',
      message: null,
      claims: 1,
      duration_ms: 5,
    });
    relay.event({ type: 'draft', label: 'B', delta: 'Late' });
    relay.event({
      type: 'fusing',
      mode: 'fused',
      drafts: ['A'],
      message: null,
      trimmed: false,
      writer: {},
    });
    relay.end();
    expect(sent.map((e) => e.type)).toEqual([
      'reply.fusion',
      'reply.draft',
      'reply.draft_end',
      'reply.draft',
      'reply.fusing',
    ]);
    expect(sent[1]).toMatchObject({
      user_message_id: 'q1',
      label: 'A',
      offset: 0,
      delta: 'Hello world',
      except: 'conn-1',
    });
    expect(sent[3]).toMatchObject({ label: 'B', offset: 0, delta: 'Late' });
  });
});
