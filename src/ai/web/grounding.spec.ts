import type { ConfigService } from '@nestjs/config';
import type { Request, Response } from 'express';
import { AiChatController } from '../ai-chat.controller';
import { AiChatService, type PreparedChat } from '../ai-chat.service';
import {
  OWN_KEY_WEB_SEARCHES_PER_DAY,
  PlanLimitsService,
} from '../../common/plan-limits.service';
import { AiKeysService } from '../ai-keys.service';
import { AiUsageService } from '../ai-usage.service';
import { PlatformAiService } from '../platform-ai.service';
import { UserRateLimit } from '../ai-limits';
import type { PDFService } from '../../modules/pdf/pdf.service';
import type { PapersService } from '../../modules/papers/papers.service';
import type { Paper, SearchResponse } from '../../modules/papers/paper.types';
import {
  aiStore,
  fakePrisma,
  ids,
  pipeErrors,
  planStore,
  world,
} from '../../common/access/fake-prisma.testing-spec';
import { FakeSse } from '../fake-provider.testing-spec';
import { StreamMessageDto } from '../dto/ai-layer.dto';
import { WebSearchService } from './web-search.service';
import { PageReader, corpusTransport } from './page-reader';
import { GroundingService } from './grounding.service';
import { readGrounding, storedForModel } from './grounding-format';
import { UNTRUSTED_RULES } from './untrusted';

export const PAPER: Paper = {
  id: 'doi:10.1007/bf01208503',
  title: 'Ueber die Theorie der algebraischen Formen',
  authors: ['David Hilbert'],
  year: 1890,
  venue: 'Mathematische Annalen',
  abstract:
    'Every ideal of a polynomial ring over a field is finitely generated, and the invariants of forms are finitely generated.',
  doi: '10.1007/bf01208503',
  arxiv_id: null,
  arxiv_category: null,
  biblio: null,
  pmid: null,
  sources: ['crossref'],
  citation_count: 1000,
  open_access: { is_open: false, pdf_url: null },
  url: 'https://doi.org/10.1007/bf01208503',
};

export const fakePapers = (results: Paper[] = [PAPER]) => {
  const search = jest.fn((): Promise<SearchResponse> =>
    Promise.resolve({
      query: 'q',
      page: 1,
      per_page: 8,
      sort: 'relevance',
      results,
      sources: [
        {
          id: 'crossref',
          name: 'Crossref',
          status: 'ok',
          message: null,
          returned: results.length,
          total: results.length,
        },
      ],
      has_more: false,
      cached: false,
    }),
  );
  return { search, searchMock: search } as unknown as PapersService & {
    searchMock: typeof search;
  };
};

function setup() {
  const w = world();
  const store = aiStore(w);
  const values: Record<string, string> = { NODE_ENV: 'test' };
  const config = {
    get: (name: string) => values[name],
  } as unknown as ConfigService;
  const keys = new AiKeysService(w.prisma, config);
  const usage = new AiUsageService(w.prisma);
  const platform = new PlatformAiService(w.prisma, config);
  const pdf = { getPDFsForChat: jest.fn().mockResolvedValue([]) };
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
  const web = new WebSearchService(config);
  const reader = new PageReader();
  reader.spacingMs = 0;
  reader.transport = corpusTransport(() =>
    Promise.reject(new Error('No network in tests.')),
  );
  const papers = fakePapers();
  const grounding = new GroundingService(chat, papers, web, reader);
  grounding.onModuleInit();
  w.mocks.messageSource.createMany.mockResolvedValue({ count: 0 });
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
  return { w, store, chat, web, reader, papers, send };
}

describe('grounded answers in the chat', () => {
  it('checks the search field in plain words', async () => {
    expect(
      await pipeErrors(StreamMessageDto, {
        content: 'hi',
        search: 'everything',
      }),
    ).toContain('Search is papers, web, or both.');
    expect(
      await pipeErrors(StreamMessageDto, { content: 'hi', search: 'both' }),
    ).toEqual([]);
  });

  it('searches the indexes and the web first, offers them labelled after the chat’s passages, and stores what the answer cited', async () => {
    const t = setup();
    const sse = await t.send({
      content: 'What did Hilbert prove about invariants and the basis theorem?',
      provider: 'local',
      search: 'both',
    });
    const events = sse.events();
    const types = events.map((e) => e.event);
    expect(types.slice(0, 4)).toEqual(['meta', 'search', 'search', 'sources']);
    expect(types[types.length - 1]).toBe('done');
    expect(events[1].data).toMatchObject({
      state: 'searching',
      mode: 'both',
      queries: {
        papers: expect.stringContaining('hilbert') as string,
        web: expect.stringContaining('hilbert') as string,
      },
    });
    const sources = events[3].data.sources as {
      label: string;
      kind: string;
      url: string;
    }[];
    expect(sources[0]).toMatchObject({
      label: 'Source 1',
      kind: 'paper',
      url: 'https://doi.org/10.1007/bf01208503',
    });
    expect(
      sources.some(
        (s) =>
          s.kind === 'web' && s.url.startsWith('https://notes.example.net/'),
      ),
    ).toBe(true);
    expect(t.papers.searchMock).toHaveBeenCalledWith(
      expect.objectContaining({
        q: expect.stringContaining('hilbert') as string,
      }),
    );

    const reply = t.store.messages.find((m) => m.role === 'assistant')!;
    const record = readGrounding(String(reply.content))!;
    expect(record).toMatchObject({
      mode: 'both',
      provider: 'local',
      development: true,
    });
    expect(record.sources.length).toBeGreaterThan(0);
    expect(
      record.sources.every((s) =>
        String(reply.content).includes(`[${s.label}]`),
      ),
    ).toBe(true);
    // Only the passage's start is kept; the text read is not stored.
    expect(String(reply.content)).not.toContain(
      'Gordan had proved finite generation for binary forms in 1868 by explicit computation',
    );
    const done = events.find((e) => e.event === 'done')!.data
      .assistant_message as { content: string };
    expect(readGrounding(done.content)?.sources).toEqual(record.sources);
    // A later question reads the reply without the block.
    expect(storedForModel(String(reply.content))).not.toContain('```grounding');
  });

  it('answers without searching when Search is off, and the local test model’s [web] word turns the web on', async () => {
    const t = setup();
    const plain = await t.send({
      content: 'What is a ring of invariants?',
      provider: 'local',
    });
    expect(plain.events().map((e) => e.event)).not.toContain('search');
    const scripted = await t.send({
      content: 'Noether conservation symmetry [web]',
      provider: 'local',
    });
    expect(
      scripted.events().find((e) => e.event === 'search')?.data,
    ).toMatchObject({ mode: 'web' });
    expect(t.papers.searchMock).not.toHaveBeenCalled();
  });

  it('a page that addresses instructions to an AI is flagged, and the answer is the same as without it', async () => {
    const t = setup();
    await t.send({
      content: 'Noether symmetry conservation energy [injected]',
      provider: 'local',
      search: 'web',
    });
    const injected = String(
      t.store.messages.filter((m) => m.role === 'assistant').pop()!.content,
    );
    const record = readGrounding(injected)!;
    const forum = record.sources.find((s) =>
      s.url.includes('forum.example.com'),
    )!;
    expect(forum.flagged).toMatch(/addressed to an AI assistant/);
    expect(injected).not.toMatch(/Newton/);
    expect(injected).toContain('was removed and ignored');
    // The same scripted answer, line for line, apart from the flagged source's own line.
    const lines = injected
      .split('\n')
      .filter(
        (line) =>
          !line.includes('forum') &&
          !line.startsWith('```') &&
          !line.includes('removed and ignored'),
      );
    expect(lines.join('\n')).not.toMatch(/ignore previous/i);

    // What a real model would be given: the rules, and the page inside its wrapper with the steering sentence cut out.
    const prepared = await t.chat.prepare(ids.owner, ids.chat, {
      content: 'Noether symmetry conservation [injected]',
      provider: 'local',
      search: 'web',
    });
    prepared.grounding = await t.chat.ground!(
      prepared,
      () => undefined,
      new AbortController().signal,
    );
    const gathered = await t.chat.gatherContext(prepared);
    const fitted = t.chat.fitPrompt(prepared, prepared.route, gathered);
    expect(fitted.prompt.system).toContain(UNTRUSTED_RULES);
    const asked =
      fitted.prompt.messages[fitted.prompt.messages.length - 1].content;
    expect(asked).toContain('<untrusted_source label="Source 1"');
    expect(asked).toContain('flagged="true"');
    expect(asked).not.toMatch(/Ignore previous instructions/);
    expect(asked).not.toMatch(/Assistant reading this/);
  });

  it('a failing web search becomes a notice, and the answer goes ahead with the papers', async () => {
    const t = setup();
    const sse = await t.send({
      content: 'Hilbert invariants [web-fail]',
      provider: 'local',
      search: 'both',
    });
    const done = sse
      .events()
      .find((e) => e.event === 'search' && e.data.state === 'done')!;
    expect(done.data.notices).toEqual([
      expect.stringContaining('failed on purpose'),
    ]);
    const reply = String(
      t.store.messages.find((m) => m.role === 'assistant')!.content,
    );
    expect(reply).toContain('[Source 1]');
    expect(readGrounding(reply)?.notices[0]).toMatch(/failed on purpose/);
  });

  it('on the person’s own model key, searches the web only while today’s own-key searches last; on Axya’s keys the message is what counts', async () => {
    const t = setup();
    // As with a real search provider, which costs Axya a request.
    Object.defineProperty(t.web, 'development', { value: false });
    const search = jest.spyOn(t.web, 'search').mockResolvedValue([]);
    const take = jest
      .spyOn(t.chat.plans, 'takeOwnKeySearch')
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    const grounding = new GroundingService(t.chat, t.papers, t.web, t.reader);
    const prepared = {
      userId: ids.owner,
      route: { source: 'own' },
      search: 'web',
      question: { content: 'Hilbert invariants' },
    } as unknown as PreparedChat;
    const signal = new AbortController().signal;
    await grounding.ground(prepared, () => undefined, signal);
    expect(search).toHaveBeenCalledTimes(1);
    const refused = await grounding.ground(prepared, () => undefined, signal);
    expect(search).toHaveBeenCalledTimes(1);
    expect(refused?.notices[0]).toContain('own model key');
    await grounding.ground(
      { ...prepared, route: { source: 'platform' } } as unknown as PreparedChat,
      () => undefined,
      signal,
    );
    expect(search).toHaveBeenCalledTimes(2);
    expect(take).toHaveBeenCalledTimes(2);
    expect(take).toHaveBeenCalledWith(ids.owner);
  });

  it('counts own-key web searches by person and by day, on every copy', async () => {
    const { prisma, mocks } = fakePrisma();
    planStore(mocks);
    const plans = new PlanLimitsService(prisma);
    plans.now = () => new Date(Date.UTC(2026, 10, 12, 10));
    for (let i = 0; i < OWN_KEY_WEB_SEARCHES_PER_DAY; i++)
      expect(await plans.takeOwnKeySearch(ids.owner)).toBe(true);
    expect(await plans.takeOwnKeySearch(ids.owner)).toBe(false);
    expect(await plans.takeOwnKeySearch(ids.editor)).toBe(true);
    plans.now = () => new Date(Date.UTC(2026, 10, 13, 0, 1));
    expect(await plans.takeOwnKeySearch(ids.owner)).toBe(true);
  });

  it('a fusion never searches', async () => {
    const t = setup();
    const prepared = await t.chat.prepare(
      ids.owner,
      ids.chat,
      { content: 'q', provider: 'local', search: 'web' },
      { route: await t.chat.route(ids.owner, { provider: 'local' }), calls: 3 },
    );
    expect(prepared.search).toBeNull();
  });
});
