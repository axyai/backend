import {
  ConflictException,
  ForbiddenException,
  HttpException,
} from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { AiChatService } from '../ai-chat.service';
import { AiKeysService } from '../ai-keys.service';
import { AiUsageService } from '../ai-usage.service';
import { PlatformAiService } from '../platform-ai.service';
import { UserRateLimit } from '../ai-limits';
import type { PDFService } from '../../modules/pdf/pdf.service';
import type { LibraryService } from '../../modules/library/library.service';
import type { LiveEvents } from '../../yjs/live-events.service';
import {
  aiStore,
  ids,
  pipeErrors,
  routesOf,
  world,
} from '../../common/access/fake-prisma.testing-spec';
import { WebSearchService } from '../web/web-search.service';
import { PageReader, corpusTransport } from '../web/page-reader';
import { fakePapers } from '../web/grounding.spec';
import { storedForModel } from '../web/grounding-format';
import { ResearchService, STALE_MS } from './research.service';
import { MessagesService } from '../../messages/messages.service';
import type { NotificationTriggers } from '../../notifications/notification-triggers.service';
import {
  ResearchController,
  ApproveResearchDto,
  ProposeResearchDto,
} from './research.controller';
import {
  checkPlanEdit,
  readResearch,
  researchBlock,
  researchMarkdown,
  withResearch,
  MAX_BLOCK_CHARS,
  type ResearchRecord,
  researchText,
  findingsMarkdown,
  keptMarkdown,
  nothingReadNote,
} from './research-format';
import { RESEARCH_CEILINGS, researchCeilings } from './research-limits';
import { readNote, readPlan } from './research-prompts';

type Row = Record<string, unknown>;

function setup(plan: 'free' | 'pro' = 'pro') {
  const w = world();
  const store = aiStore(w);
  for (const user of store.users) user.subscription_tier = plan;
  const values: Record<string, string> = { NODE_ENV: 'test' };
  const config = {
    get: (name: string) => values[name],
  } as unknown as ConfigService;
  const keys = new AiKeysService(w.prisma, config);
  const usage = new AiUsageService(w.prisma);
  const platform = new PlatformAiService(w.prisma, config);
  const chat = new AiChatService(config, w.prisma, usage, keys, platform, {
    getPDFsForChat: jest.fn(),
  } as unknown as PDFService);
  chat.limits = [new UserRateLimit(1_000, 60_000)];
  chat.findSources = jest.fn().mockResolvedValue([
    {
      label: 'Source 1',
      kind: 'passage',
      pdfId: ids.pdf,
      fileName: 'invariants.pdf',
      page: 4,
      text: 'The ring of invariants of a finite group is finitely generated, by Noether’s bound.',
      start: 12,
      end: 90,
      score: 0.6,
      highlightId: null,
    },
  ]);
  const web = new WebSearchService(config);
  const reader = new PageReader();
  reader.spacingMs = 0;
  reader.transport = corpusTransport(() =>
    Promise.reject(new Error('No network in tests.')),
  );
  const papers = fakePapers();
  const library = {
    list: jest.fn().mockResolvedValue({
      items: [],
      page: 1,
      per_page: 3,
      total: 0,
      has_more: false,
    }),
  } as unknown as LibraryService;
  const events: Row[] = [];
  const live = {
    message: jest.fn(
      (chatId: string, id: string, type: string, extra?: Row) => {
        events.push({ type, id, ...extra });
        return Promise.resolve();
      },
    ),
    chat: jest.fn((chatId: string, event: Row) => events.push(event)),
  } as unknown as LiveEvents;
  const sourceRows: Row[] = [];
  w.mocks.pDF.findMany.mockResolvedValue([{ file_name: 'invariants.pdf' }]);
  w.mocks.message.update.mockImplementation(
    (args: { where: Row; data: Row }) => {
      const row = store.messages.find((m) => m.id === args.where.id)!;
      Object.assign(row, args.data, { updated_at: new Date() });
      return Promise.resolve({ ...row });
    },
  );
  w.mocks.message.findUnique.mockImplementation((args: { where: Row }) =>
    Promise.resolve(store.messages.find((m) => m.id === args.where.id) ?? null),
  );
  // The conditional update a run's held count is released with: `research_counted` equal to a value, or `{ not: null }`.
  w.mocks.message.updateMany.mockImplementation(
    (args: { where: Row; data: Row }) => {
      const row = store.messages.find((m) => m.id === args.where.id);
      const want = args.where.research_counted;
      const have = row?.research_counted ?? null;
      const matches =
        want === undefined ||
        (want !== null && typeof want === 'object'
          ? have !== null
          : have === want);
      if (!row || !matches) return Promise.resolve({ count: 0 });
      Object.assign(row, args.data);
      return Promise.resolve({ count: 1 });
    },
  );
  w.mocks.messageSource.createMany.mockImplementation(
    (args: { data: Row[] }) => {
      sourceRows.push(...args.data);
      return Promise.resolve({ count: args.data.length });
    },
  );
  const notified: Row[] = [];
  const notify = {
    researchFinished: (input: Row) => {
      notified.push(input);
      return Promise.resolve();
    },
  } as unknown as NotificationTriggers;
  const research = new ResearchService(
    config,
    w.prisma,
    chat,
    usage,
    web,
    reader,
    papers,
    library,
    live,
    notify,
  );
  research.localPaceScale = 0;
  const propose = (content: string, userId = ids.owner) =>
    research.propose(userId, ids.chat, { content, provider: 'local' }, null);
  const recordOf = (id: string) =>
    readResearch(String(store.messages.find((m) => m.id === id)!.content))!;
  const used = (measure = 'messages') =>
    Number(
      store.planUsage.find(
        (r) => r.user_id === ids.owner && r.measure === measure,
      )?.used ?? 0,
    );
  return {
    w,
    store,
    chat,
    research,
    papers,
    library,
    live,
    events,
    sourceRows,
    propose,
    recordOf,
    used,
    notified,
  };
}

describe('the research routes', () => {
  it('are declared on paths nothing else uses, and check their bodies in plain words', async () => {
    expect(routesOf(ResearchController).sort()).toEqual(
      [
        'GET ai/research',
        'GET chats/:id/research/:messageId',
        'POST chats/:id/research',
        'POST chats/:id/research/:messageId/approve',
        'POST chats/:id/research/:messageId/cancel',
        'POST chats/:id/research/:messageId/stop',
      ].sort(),
    );
    expect(
      await pipeErrors(ApproveResearchDto, {
        sub_questions: [{ question: 'x', where: ['moon'] }],
      }),
    ).toEqual([
      expect.stringContaining(
        'A sub-question looks in papers, web, chat, or library.',
      ),
    ]);
  });

  it('a viewer cannot propose, and only the asker can approve', async () => {
    const t = setup();
    const controller = new ResearchController(t.research, t.w.prisma);
    await expect(
      controller.propose(
        ids.viewer,
        ids.chat,
        { content: 'Hilbert invariants' },
        undefined,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    const { assistant_message } = await t.propose(
      'Hilbert invariants [research]',
    );
    await expect(
      t.research.approve(ids.editor, ids.chat, assistant_message.id, {}),
    ).rejects.toThrow(/Only owner, who asked/);
  });
});

describe('a deep research run', () => {
  it('proposes a plan and waits: one model call recorded, nothing counted against the month, nothing searched', async () => {
    const t = setup();
    const { user_message, assistant_message } = await t.propose(
      'How were the rings of invariants shown to be finitely generated? [research]',
    );
    expect(user_message.role).toBe('user');
    const record = t.recordOf(assistant_message.id);
    expect(record).toMatchObject({
      phase: 'proposed',
      title: 'Finite generation of rings of invariants',
      plan: { id: 'pro' },
      ceilings: RESEARCH_CEILINGS.pro,
      available: ['papers', 'web', 'chat', 'library'],
    });
    expect(record.steps).toHaveLength(4);
    expect(record.steps[0].where).toEqual(['papers', 'web']);
    expect(t.store.usage).toHaveLength(1);
    expect(t.used()).toBe(0);
    expect(t.papers.searchMock).not.toHaveBeenCalled();
    expect(
      String(
        t.store.messages.find((m) => m.id === assistant_message.id)!.content,
      ),
    ).toMatch(/^\*\*Research plan: Finite generation/);
  });

  it('runs after approval: searches, reads, notes, writes a cited report, and counts what it researched', async () => {
    const t = setup();
    const { assistant_message } = await t.propose(
      'How were the rings of invariants shown to be finitely generated? [research]',
    );
    await t.research.approve(ids.owner, ids.chat, assistant_message.id, {});
    expect(t.used()).toBe(4 + RESEARCH_CEILINGS.pro.follow_ups);
    await t.research.settled(assistant_message.id);
    const record = t.recordOf(assistant_message.id);
    expect(record.phase).toBe('complete');
    expect(record.steps.every((s) => s.state === 'done')).toBe(true);
    expect(record.sources.length).toBeGreaterThan(3);
    expect(record.sources.map((s) => s.kind)).toEqual(
      expect.arrayContaining(['web', 'paper', 'pdf']),
    );
    // Robots and a failing site are listed as skipped, with why.
    expect(record.skipped).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          url: 'https://archive.example.net/private/noether-letters',
          reason: 'robots',
        }),
        expect.objectContaining({
          reason: 'failed',
          message: 'The site answered 503.',
        }),
      ]),
    );
    const content = String(
      t.store.messages.find((m) => m.id === assistant_message.id)!.content,
    );
    expect(content).toContain('## What remains uncertain');
    expect(record.uncertain.length).toBeGreaterThan(0);
    for (const label of [...content.matchAll(/\[(Source \d+)\]/g)].map(
      (m) => m[1],
    ))
      expect(record.sources.some((s) => s.label === label)).toBe(true);
    // One usage row per model call: the plan, one note per sub-question, the report.
    expect(record.steps.every((s) => s.note && /finding/.test(s.note))).toBe(
      true,
    );
    expect(t.store.usage).toHaveLength(1 + 4 + 1);
    expect(record.used.model_calls).toBe(5);
    // Messages counted: the four researched; the unused follow-ups given back.
    expect(t.used()).toBe(4);
    expect(record.counted).toMatchObject({
      amount: 4 + RESEARCH_CEILINGS.pro.follow_ups,
      returned: RESEARCH_CEILINGS.pro.follow_ups,
    });
    // The chat's PDF passage the report cited opens in the reader like any reply's.
    const pdfLabel = record.sources.find((s) => s.kind === 'pdf')!.label;
    if (content.includes(`[${pdfLabel}]`))
      expect(t.sourceRows).toEqual([
        expect.objectContaining({
          pdf_id: ids.pdf,
          label: pdfLabel,
          kind: 'cited',
        }),
      ]);
    // Everyone in the chat saw each step, and the report as it was written.
    expect(
      t.events.filter((e) => e.type === 'message.updated').length,
    ).toBeGreaterThan(8);
    expect(t.events.some((e) => e.type === 'research.text')).toBe(true);
    // The person who asked is told it finished, once.
    expect(t.notified).toEqual([
      {
        userId: ids.owner,
        chatId: ids.chat,
        messageId: assistant_message.id,
        ok: true,
      },
    ]);
    // It survives a reload: the stored message reads back whole, and a later question reads it without the block.
    expect(readResearch(withResearch('x', record))).toEqual(record);
    expect(storedForModel(content)).not.toContain('```research');
    expect(researchMarkdown(content)).toContain('## Sources read');
  });

  it("reads the chat's recordings' transcripts as sources too, and they open in the player at their time", async () => {
    const t = setup();
    const recording = '0b6f2c1e-8d1b-4a53-9a43-0d7c1b7f3a01';
    // A chat with a transcribed recording and no paper still offers itself to the run.
    t.w.mocks.pDF.findMany.mockResolvedValue([]);
    t.w.mocks.recording.findMany.mockResolvedValue([
      { title: 'Seminar on invariant theory' },
    ]);
    (t.chat.findSources as jest.Mock).mockResolvedValue([
      {
        label: 'Source 1',
        kind: 'passage',
        pdfId: '',
        recording: { id: recording, startMs: 42_000, endMs: 71_500 },
        fileName: 'Seminar on invariant theory',
        page: 0,
        text: 'Hilbert proved the ring of invariants is finitely generated by his basis theorem.',
        start: null,
        end: null,
        score: 0.7,
        highlightId: null,
      },
    ]);
    const { assistant_message } = await t.propose(
      'How were the rings of invariants shown to be finitely generated? [research]',
    );
    const proposed = t.recordOf(assistant_message.id);
    expect(proposed.available).toContain('chat');
    await t.research.approve(ids.owner, ids.chat, assistant_message.id, {});
    await t.research.settled(assistant_message.id);
    const record = t.recordOf(assistant_message.id);
    const spoken = record.sources.filter((s) => s.kind === 'recording');
    expect(spoken.length).toBeGreaterThan(0);
    expect(spoken[0]).toMatchObject({
      title: 'Seminar on invariant theory',
      recording_id: recording,
      start_ms: 42_000,
      end_ms: 71_500,
      pdf_id: null,
    });
    const content = String(
      t.store.messages.find((m) => m.id === assistant_message.id)!.content,
    );
    expect(researchMarkdown(content)).toContain(
      'Seminar on invariant theory, 0:42',
    );
    // Cited, it is stored like a reply's recording source.
    if (content.includes(`[${spoken[0].label}]`))
      expect(t.sourceRows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            label: spoken[0].label,
            recording_id: recording,
            start_ms: 42_000,
            pdf_id: null,
          }),
        ]),
      );
    expect(readResearch(withResearch('x', record))).toEqual(record);
  });

  it('follows up where the notes show a gap, within the ceiling', async () => {
    const t = setup();
    const { assistant_message } = await t.propose(
      'Hilbert invariants finitely generated [research-gap]',
    );
    await t.research.approve(ids.owner, ids.chat, assistant_message.id, {});
    await t.research.settled(assistant_message.id);
    const record = t.recordOf(assistant_message.id);
    const follow = record.steps.filter((s) => s.round === 1);
    expect(follow).toHaveLength(1);
    expect(follow[0]).toMatchObject({ parent: 'q1', state: 'done' });
    expect(record.used).toMatchObject({ follow_ups: 1, rounds: 1 });
    expect(t.used()).toBe(5);
  });

  it('keeps to the Free plan’s smaller ceilings, stated before approval', async () => {
    const t = setup('free');
    const { assistant_message } = await t.propose(
      'Hilbert invariants [research-ceiling]',
    );
    const proposed = t.recordOf(assistant_message.id);
    expect(proposed.ceilings).toEqual(researchCeilings('free'));
    expect(proposed.steps).toHaveLength(3);
    expect(proposed.note).toMatch(/Cut to 3 sub-questions, the most on Free/);
    await expect(
      t.research.approve(ids.owner, ids.chat, assistant_message.id, {
        sub_questions: [1, 2, 3, 4].map((n) => ({
          question: `Question ${n}`,
          where: ['papers'],
        })),
      }),
    ).rejects.toThrow(/allows 3 sub-questions/);
    await t.research.approve(ids.owner, ids.chat, assistant_message.id, {});
    await t.research.settled(assistant_message.id);
    const record = t.recordOf(assistant_message.id);
    expect(record.used.sources).toBeLessThanOrEqual(8);
    expect(record.used.model_calls).toBeLessThanOrEqual(5);
  });

  it('says plainly when the month has too few messages left for the run, and what would fit', async () => {
    const t = setup('free');
    t.store.planUsage.push({
      user_id: ids.owner,
      measure: 'messages',
      period: new Date(
        Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1),
      ),
      used: 8,
    });
    const { assistant_message } = await t.propose(
      'Hilbert invariants [research]',
    );
    await expect(
      t.research.approve(ids.owner, ids.chat, assistant_message.id, {}),
    ).rejects.toMatchObject({
      response: expect.objectContaining({
        code: 'plan_limit',
        requested: 4,
        message: expect.stringContaining(
          'This run can count up to 4 monthly messages',
        ) as string,
      }) as object,
    });
    await expect(
      t.research.approve(ids.owner, ids.chat, assistant_message.id, {}),
    ).rejects.toThrow(/has 2 left this month\. Keep one sub-question to fit/);
    expect(t.recordOf(assistant_message.id).phase).toBe('proposed');
  });

  it('a person can edit the plan before approving it', async () => {
    const t = setup();
    const { assistant_message } = await t.propose(
      'Hilbert invariants [research]',
    );
    await expect(
      t.research.approve(ids.owner, ids.chat, assistant_message.id, {
        sub_questions: [{ question: 'x', where: ['papers'] }],
      }),
    ).rejects.toThrow(/between 3 and 300 characters/);
    await t.research.approve(ids.owner, ids.chat, assistant_message.id, {
      sub_questions: [{ question: 'What is Noether’s bound?', where: ['web'] }],
    });
    await t.research.settled(assistant_message.id);
    const record = t.recordOf(assistant_message.id);
    expect(record.steps.map((s) => s.question)).toEqual([
      'What is Noether’s bound?',
    ]);
    expect(t.papers.searchMock).not.toHaveBeenCalled();
    await expect(
      t.research.approve(ids.owner, ids.chat, assistant_message.id, {}),
    ).rejects.toThrow(/already approved/);
  });

  it('cancelling a plan spends nothing more', async () => {
    const t = setup();
    const { assistant_message } = await t.propose('Hilbert invariants');
    await t.research.cancel(ids.owner, ids.chat, assistant_message.id);
    expect(t.recordOf(assistant_message.id).phase).toBe('cancelled');
    expect(
      t.store.messages.find((m) => m.id === assistant_message.id)!.status,
    ).toBe('complete');
    expect(t.used()).toBe(0);
    await expect(
      t.research.approve(ids.owner, ids.chat, assistant_message.id, {}),
    ).rejects.toThrow(/cancelled/);
  });

  it('Stop ends it at once, keeps what was found, and gives back what it did not research', async () => {
    const t = setup();
    t.research.localPaceScale = 0.02;
    const { assistant_message } = await t.propose(
      'Hilbert invariants [research-slow]',
    );
    await t.research.approve(ids.owner, ids.chat, assistant_message.id, {});
    while (
      !t.recordOf(assistant_message.id).steps.some((s) => s.state === 'done')
    )
      await new Promise((done) => setTimeout(done, 10));
    await t.research.stop(ids.owner, ids.chat, assistant_message.id, false);
    await t.research.settled(assistant_message.id);
    const record = t.recordOf(assistant_message.id);
    expect(record.phase).toBe('stopped');
    expect(record.note).toMatch(/Stopped by owner/);
    // Why the run ended is said once, on the run: the steps it never reached are skipped with no note of their own.
    const skipped = record.steps.filter((s) => s.state === 'skipped');
    expect(skipped.length).toBeGreaterThan(0);
    expect(skipped.every((s) => s.note === null)).toBe(true);
    const content = String(
      t.store.messages.find((m) => m.id === assistant_message.id)!.content,
    );
    expect(content).toContain('### What did Hilbert prove');
    expect(researchText(content)).not.toContain('Stopped by');
    expect(t.used()).toBe(
      record.steps.filter((s) => s.state === 'done').length,
    );
    expect(
      t.store.messages.find((m) => m.id === assistant_message.id)!.status,
    ).toBe('stopped');
  });

  it('Write the report now ends the searching and writes from what was found', async () => {
    const t = setup();
    t.research.localPaceScale = 0.02;
    const { assistant_message } = await t.propose(
      'Hilbert invariants [research-slow]',
    );
    await t.research.approve(ids.owner, ids.chat, assistant_message.id, {});
    while (
      !t.recordOf(assistant_message.id).steps.some((s) => s.state === 'done')
    )
      await new Promise((done) => setTimeout(done, 10));
    await t.research.stop(ids.owner, ids.chat, assistant_message.id, true);
    await t.research.settled(assistant_message.id);
    const record = t.recordOf(assistant_message.id);
    expect(record.phase).toBe('complete');
    expect(record.note).toMatch(/Written early/);
    expect(
      String(
        t.store.messages.find((m) => m.id === assistant_message.id)!.content,
      ),
    ).toContain('## What remains uncertain');
  });

  it('a search provider failing part way is kept as skipped, and a report that fails keeps what was written', async () => {
    const t = setup();
    const { assistant_message } = await t.propose(
      'Hilbert invariants [research-fail]',
    );
    await t.research.approve(ids.owner, ids.chat, assistant_message.id, {});
    await t.research.settled(assistant_message.id);
    const record = t.recordOf(assistant_message.id);
    expect(record.skipped).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'search',
          reason: 'search_failed',
          message: expect.stringContaining('second web search') as string,
        }),
      ]),
    );
    expect(record.phase).toBe('failed');
    expect(record.note).toMatch(
      /The report failed: The local test model failed on purpose/,
    );
    const row = t.store.messages.find((m) => m.id === assistant_message.id)!;
    expect(row.status).toBe('failed');
    expect(String(row.content)).toContain('---');
    expect(t.store.usage.filter((u) => u.ok === false)).toHaveLength(1);
  });

  it('a model that fails twice in a row stops the run, findings kept', async () => {
    const t = setup();
    const { assistant_message } = await t.propose('Hilbert invariants');
    // Approve on the person's own provider, which the test model stands in for, failing every call.
    const record = t.recordOf(assistant_message.id);
    t.research.callModel = () =>
      Promise.reject(Object.assign(new Error('down'), { status: 503 }));
    const route = await t.chat.route(ids.owner, { provider: 'local' });
    jest.spyOn(t.chat, 'route').mockResolvedValue({
      ...route,
      source: 'own',
      provider: 'openai',
      model: 'gpt-test',
      modelName: 'GPT test',
    });
    expect(record.phase).toBe('proposed');
    await t.research.approve(ids.owner, ids.chat, assistant_message.id, {});
    await t.research.settled(assistant_message.id);
    const ended = t.recordOf(assistant_message.id);
    expect(ended.phase).toBe('failed');
    expect(ended.note).toMatch(/failed twice in a row/);
    const failed = ended.steps.filter((s) => s.state === 'failed');
    expect(failed).toHaveLength(2);
    // Each place says what it alone knows: the first failed step has the provider's reason, the second that it failed the same way, the steps never reached nothing, and the reply's text is empty because nothing was found.
    expect(failed[0].note).not.toMatch(/twice in a row|same way/);
    expect(failed[1].note).toBe('Failed the same way.');
    expect(
      ended.steps
        .filter((s) => s.state === 'skipped')
        .every((s) => s.note === null),
    ).toBe(true);
    const said = [ended.note, ...ended.steps.map((s) => s.note)].filter(
      Boolean,
    );
    expect(new Set(said).size).toBe(said.length);
    expect(
      researchText(
        String(
          t.store.messages.find((m) => m.id === assistant_message.id)!.content,
        ),
      ),
    ).toBe('');
    expect(t.used('messages_own_key')).toBe(0);
  });

  it('researches a question again as a new plan beside the old run, and only once that run has ended', async () => {
    const t = setup();
    const first = await t.propose('Hilbert invariants [research]');
    const again = (id: string) =>
      t.research.propose(
        ids.owner,
        ids.chat,
        { regenerate_of: id, provider: 'local' },
        null,
      );
    // A plan still waiting is approved or cancelled first.
    await expect(again(first.assistant_message.id)).rejects.toThrow(
      /still waiting/,
    );
    await t.research.approve(
      ids.owner,
      ids.chat,
      first.assistant_message.id,
      {},
    );
    await t.research.settled(first.assistant_message.id);
    const questions = () =>
      t.store.messages.filter(
        (m) => m.role === 'user' && m.id === first.user_message.id,
      ).length;
    const before = t.store.messages.length;
    const second = await again(first.assistant_message.id);
    // No second question: the new plan is another reply to the same one, so the thread shows it as a version.
    expect(t.store.messages).toHaveLength(before + 1);
    expect(questions()).toBe(1);
    expect(second.user_message.id).toBe(first.user_message.id);
    expect(second.assistant_message.id).not.toBe(first.assistant_message.id);
    expect(second.assistant_message.parent_message_id).toBe(
      first.user_message.id,
    );
    expect(t.recordOf(second.assistant_message.id)).toMatchObject({
      phase: 'proposed',
      question: 'Hilbert invariants [research]',
    });
    expect(t.recordOf(first.assistant_message.id).phase).toBe('complete');
    // The question's own message is not announced a second time; the new plan is.
    expect(
      t.events.filter(
        (e) => e.type === 'message.created' && e.id === first.user_message.id,
      ),
    ).toHaveLength(1);
    expect(
      t.events.some(
        (e) =>
          e.type === 'message.created' && e.id === second.assistant_message.id,
      ),
    ).toBe(true);
    // A reply that is not a research run is refused in words.
    await expect(again(first.user_message.id)).rejects.toThrow(
      /not a research run/,
    );
    expect(
      await pipeErrors(ProposeResearchDto, {
        regenerate_of: first.assistant_message.id,
      }),
    ).toEqual([]);
    expect(await pipeErrors(ProposeResearchDto, {})).toContain(
      'Write the research question as text.',
    );
  });

  it('one person runs one research run at a time', async () => {
    const t = setup();
    t.research.localPaceScale = 0.05;
    const first = await t.propose('Hilbert invariants [research-slow]');
    const second = await t.propose('Noether symmetry');
    await t.research.approve(
      ids.owner,
      ids.chat,
      first.assistant_message.id,
      {},
    );
    await expect(
      t.research.approve(ids.owner, ids.chat, second.assistant_message.id, {}),
    ).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'research_busy' }) as object,
    });
    await t.research.stop(
      ids.owner,
      ids.chat,
      first.assistant_message.id,
      false,
    );
    await t.research.settled(first.assistant_message.id);
  });

  it('after a restart, a run no server is writing is marked interrupted, its findings kept and its unused messages given back', async () => {
    const t = setup();
    const { assistant_message } = await t.propose(
      'Hilbert invariants [research]',
    );
    await t.research.approve(ids.owner, ids.chat, assistant_message.id, {});
    await t.research.settled(assistant_message.id);
    const done = t.recordOf(assistant_message.id);
    // A copy of a run as a server left it, half way, two minutes and more ago.
    const half: ResearchRecord = {
      ...done,
      phase: 'running',
      steps: done.steps.map((s, i) => (i < 2 ? s : { ...s, state: 'pending' })),
      counted: {
        measure: 'messages',
        period: done.counted!.period,
        amount: 7,
        returned: 0,
      },
      beat_at: new Date(Date.now() - STALE_MS - 1_000).toISOString(),
    };
    const row = {
      id: '12121212-1212-4212-8212-121212121212',
      chat_id: ids.chat,
      user_id: ids.owner,
      role: 'assistant',
      content: withResearch('plan', half),
      status: 'complete',
      // What the server that approved it held for it, beside the message.
      research_counted: JSON.stringify({
        measure: 'messages',
        period: done.counted!.period,
        amount: 7,
      }) as string | null,
      updated_at: new Date(),
      created_at: new Date(),
    };
    t.store.messages.push(row);
    t.store.planUsage.find(
      (r) => r.user_id === ids.owner && r.measure === 'messages',
    )!.used = 11;
    t.w.mocks.message.findMany.mockResolvedValueOnce([row]);
    const testConfig = {
      get: (name: string) => (name === 'NODE_ENV' ? 'test' : undefined),
    } as unknown as ConfigService;
    const restarted = new ResearchService(
      testConfig,
      t.w.prisma,
      t.chat,
      new AiUsageService(t.w.prisma),
      new WebSearchService(testConfig),
      new PageReader(),
      t.papers,
      t.library,
      t.live,
    );
    await restarted.onApplicationBootstrap();
    const after = t.recordOf(row.id);
    expect(after.phase).toBe('interrupted');
    expect(after.note).toMatch(/server restart/);
    expect(after.steps.slice(2).every((s) => s.state === 'skipped')).toBe(true);
    // The restart is said once, in the run's note: not again in each step it cut off, nor in the findings kept as the reply's text.
    expect(after.steps.slice(2).every((s) => s.note === null)).toBe(true);
    expect(researchText(String(row.content))).not.toMatch(/restart/);
    expect(after.counted).toMatchObject({ amount: 7, returned: 5 });
    expect(t.used()).toBe(6);
    expect(row.status).toBe('stopped');
    expect(row.research_counted).toBeNull();
    // A fresh run is left alone.
    const fresh = {
      ...row,
      id: '13131313-1313-4313-8313-131313131313',
      content: withResearch('plan', {
        ...half,
        beat_at: new Date().toISOString(),
      }),
    };
    t.store.messages.push(fresh);
    await restarted.get(ids.chat, fresh.id);
    expect(t.recordOf(fresh.id).phase).toBe('running');
  });
});

describe('the count a run gives back is the one the server held, never one written in a message', () => {
  const stale = () => new Date(Date.now() - STALE_MS - 1_000).toISOString();
  const forged = (t: ReturnType<typeof setup>, amount: number) =>
    ({
      v: 1,
      phase: 'running',
      question: 'q',
      title: 't',
      asked_by: { id: ids.owner, name: 'Owner' },
      model: {},
      plan: {},
      ceilings: {},
      available: [],
      steps: [],
      sources: [],
      skipped: [],
      notes: [],
      uncertain: [],
      used: {},
      counted: {
        measure: 'messages',
        period: t.store.planUsage[0]?.period ?? new Date().toISOString(),
        amount,
        returned: 0,
      },
      created_at: stale(),
      started_at: stale(),
      ended_at: null,
      beat_at: stale(),
      note: null,
    }) as unknown as ResearchRecord;

  it('a block a person wrote into an assistant message (POST /chats/:id/messages, an edit, or a model asked to repeat it) gives nothing back', async () => {
    const t = setup('free');
    const period = new Date(
      Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1),
    );
    t.store.planUsage.push({
      user_id: ids.owner,
      measure: 'messages',
      period,
      used: 9,
    });
    const row = {
      id: '14141414-1414-4414-8414-141414141414',
      chat_id: ids.chat,
      user_id: ids.owner,
      role: 'assistant',
      content: `x\n\n\`\`\`research\n${JSON.stringify({ ...forged(t, 9), counted: { measure: 'messages', period: period.toISOString(), amount: 9, returned: 0 } })}\n\`\`\``,
      status: 'complete',
      research_counted: null,
      updated_at: new Date(),
      created_at: new Date(),
    };
    t.store.messages.push(row);
    expect(readResearch(row.content)?.counted?.amount).toBe(9);
    await t.research.get(ids.chat, row.id);
    expect(t.used()).toBe(9);
    // The start-up sweep reads the same rows.
    t.w.mocks.message.findMany.mockResolvedValueOnce([row]);
    await t.research.sweep();
    expect(t.used()).toBe(9);
  });

  it('approving holds the count beside the message, ending releases it, and its text cannot be edited while it is held', async () => {
    const t = setup();
    const { assistant_message } = await t.propose(
      'Hilbert invariants [research]',
    );
    const row = t.store.messages.find((m) => m.id === assistant_message.id)!;
    expect(row.research_counted ?? null).toBeNull();
    await t.research.approve(ids.owner, ids.chat, assistant_message.id, {});
    const held = JSON.parse(String(row.research_counted)) as Row;
    expect(held).toMatchObject({
      measure: 'messages',
      amount: t.recordOf(assistant_message.id).counted!.amount,
    });
    const messages = new MessagesService(t.w.prisma);
    await expect(
      messages.updateContent(assistant_message.id, 'x'),
    ).rejects.toBeInstanceOf(ConflictException);
    await t.research.settled(assistant_message.id);
    expect(row.research_counted).toBeNull();
    const after = t.used();
    // Ended and released: reading it again, or a sweep, gives nothing more back.
    await t.research.get(ids.chat, assistant_message.id);
    expect(t.used()).toBe(after);
  });

  it('two requests that find the same stale run settle it once', async () => {
    const t = setup();
    const { assistant_message } = await t.propose(
      'Hilbert invariants [research]',
    );
    await t.research.approve(ids.owner, ids.chat, assistant_message.id, {});
    await t.research.settled(assistant_message.id);
    const done = t.recordOf(assistant_message.id);
    const row = {
      id: '15151515-1515-4515-8515-151515151515',
      chat_id: ids.chat,
      user_id: ids.owner,
      role: 'assistant',
      content: withResearch('plan', {
        ...done,
        phase: 'running',
        steps: done.steps.map((s) => ({ ...s, state: 'pending' as const })),
        beat_at: stale(),
      }),
      status: 'complete',
      research_counted: JSON.stringify({
        measure: 'messages',
        period: done.counted!.period,
        amount: 4,
      }) as string | null,
      updated_at: new Date(),
      created_at: new Date(),
    };
    t.store.messages.push(row);
    t.store.planUsage.find(
      (r) => r.user_id === ids.owner && r.measure === 'messages',
    )!.used = 20;
    await Promise.all([
      t.research.get(ids.chat, row.id),
      t.research.get(ids.chat, row.id),
      t.research.get(ids.chat, row.id),
    ]);
    expect(t.used()).toBe(16);
    expect(row.research_counted).toBeNull();
  });
});

describe('what an ended run says, each place once', () => {
  const record = (notes: ResearchRecord['notes']) =>
    ({
      title: 'Finite generation',
      steps: [
        { id: 'q1', question: 'What did Hilbert prove?' },
        { id: 'q2', question: 'Where does it fail?' },
      ],
      notes,
    }) as unknown as ResearchRecord;

  it('keeps the findings as the text, and nothing at all when nothing was noted', () => {
    expect(findingsMarkdown(record([]))).toBe('');
    expect(keptMarkdown('', record([]))).toBe('');
    expect(keptMarkdown('Half a report', record([]))).toBe('Half a report');
    const found = record([
      {
        step: 'q1',
        findings: [{ text: 'A finite basis exists.', labels: ['Source 1'] }],
        gaps: [],
      },
    ]);
    expect(findingsMarkdown(found)).toBe(
      '## Finite generation\n\n### What did Hilbert prove?\n\n- A finite basis exists. [Source 1]',
    );
    expect(keptMarkdown('Half a report', found)).toBe(
      `Half a report\n\n---\n\n${findingsMarkdown(found)}`,
    );
  });

  it('a step that read nothing says whether it found nothing or could read none of what it found', () => {
    expect(nothingReadNote(0, 0)).toBe('No results.');
    expect(nothingReadNote(1, 1)).toBe('1 result, none readable.');
    expect(nothingReadNote(5, 0)).toBe('5 results, none read.');
  });
});

describe('the stored research block and the model’s answers', () => {
  it('stays under its size by shortening snippets and notes first', () => {
    const t = { title: 'x'.repeat(300) };
    const base = readResearch(
      withResearch('x', {
        v: 1,
        phase: 'complete',
        question: 'q',
        title: 'T',
        asked_by: { id: 'a', name: 'A' },
        model: {
          provider: 'local',
          provider_name: 'Local',
          model: 'm',
          name: 'M',
          source: 'local',
          requested_provider: null,
          requested_model: null,
        },
        plan: { id: 'pro', name: 'Pro' },
        ceilings: RESEARCH_CEILINGS.pro,
        available: ['web'],
        steps: [],
        sources: [],
        skipped: [],
        notes: [],
        uncertain: [],
        used: {
          model_calls: 0,
          sources: 0,
          follow_ups: 0,
          rounds: 0,
          input_tokens: 0,
          output_tokens: 0,
        },
        counted: null,
        created_at: '',
        started_at: null,
        ended_at: null,
        beat_at: '',
        note: null,
        development: true,
      }),
    )!;
    const big: ResearchRecord = {
      ...base,
      sources: Array.from({ length: 80 }, (_, i) => ({
        label: `Source ${i + 1}`,
        kind: 'web' as const,
        title: t.title,
        url: `https://e${i}.example.org/${'p'.repeat(1_500)}`,
        site: 's',
        date: null,
        snippet: 'y'.repeat(600),
        flagged: null,
        read: 'page' as const,
        step: 'q1',
        paper: null,
        pdf_id: null,
        page: null,
        start: null,
        end: null,
      })),
      notes: Array.from({ length: 40 }, (_, i) => ({
        step: `q${i}`,
        findings: Array.from({ length: 12 }, () => ({
          text: 'z'.repeat(800),
          labels: ['Source 1'],
        })),
        gaps: [],
      })),
    };
    expect(researchBlock(big).length).toBeLessThanOrEqual(MAX_BLOCK_CHARS);
    expect(readResearch('```research\n{"v":2}\n```')).toBeNull();
  });

  it('checks an edited plan', () => {
    expect(checkPlanEdit([], RESEARCH_CEILINGS.pro, ['papers'])).toMatchObject({
      ok: false,
      message: 'Keep at least one sub-question, or cancel the plan.',
    });
    expect(
      checkPlanEdit(
        [{ question: 'What is a basis?', where: ['web'] }],
        RESEARCH_CEILINGS.pro,
        ['papers'],
      ),
    ).toMatchObject({
      ok: false,
      message: expect.stringContaining(
        'Choose where sub-question 1 looks',
      ) as string,
    });
    expect(
      checkPlanEdit(
        [{ question: '  What   is a basis? ', where: ['papers', 'papers'] }],
        RESEARCH_CEILINGS.pro,
        ['papers'],
      ),
    ).toMatchObject({
      ok: true,
      steps: [
        expect.objectContaining({
          question: 'What is a basis?',
          where: ['papers'],
        }),
      ],
    });
  });

  it('reads a plan and a note leniently, trusting only labels it was given', () => {
    expect(
      readPlan(
        'Sure! ```json\n{"title":"T","sub_questions":[{"question":"First one?","where":["moon"]},{"question":"Second?","where":["web"]}]}\n```',
        5,
        ['papers', 'web'],
      ),
    ).toEqual({
      title: 'T',
      steps: [
        expect.objectContaining({
          question: 'First one?',
          where: ['papers', 'web'],
        }),
        expect.objectContaining({ question: 'Second?', where: ['web'] }),
      ],
    });
    expect(readPlan('no json here', 5, ['web'])).toBeNull();
    expect(
      readNote(
        '{"findings":[{"text":"A fact.","sources":["Source 2","Source 9"]}],"gaps":["more"]}',
        'q1',
        ['Source 2'],
      ),
    ).toEqual({
      step: 'q1',
      findings: [{ text: 'A fact.', labels: ['Source 2'] }],
      gaps: ['more'],
    });
    expect(
      readNote('Plain prose citing Source 2 and Source 7.', 'q1', ['Source 2'])
        .findings,
    ).toEqual([
      {
        text: 'Plain prose citing Source 2 and Source 7.',
        labels: ['Source 2'],
      },
    ]);
  });

  it('refuses a stop or an approval for a message that is not a run', async () => {
    const t = setup();
    await expect(
      t.research.approve(ids.owner, ids.chat, ids.message, {}),
    ).rejects.toBeInstanceOf(HttpException);
  });
});
