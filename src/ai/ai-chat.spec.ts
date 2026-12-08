import {
  ForbiddenException,
  HttpException,
  NotFoundException,
} from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { Request, Response } from 'express';
import { AiChatController } from './ai-chat.controller';
import {
  AiChatService,
  fitHistory,
  mergeTurns,
  type ChatTurn,
} from './ai-chat.service';
import { AiKeysService } from './ai-keys.service';
import { AiUsageService } from './ai-usage.service';
import { PlatformAiService } from './platform-ai.service';
import { UserRateLimit } from './ai-limits';
import { StreamMessageDto } from './dto/ai-layer.dto';
import type { PDFService } from '../modules/pdf/pdf.service';
import { ChatsController } from '../chats/chats.controller';
import {
  aiStore,
  ids,
  pipeErrors,
  routesOf,
  world,
} from '../common/access/fake-prisma.testing-spec';
import {
  FakeSse,
  GOOD_KEY,
  PROVIDER_SECRET_WORDS,
  startFakeProvider,
  type FakeProvider,
} from './fake-provider.testing-spec';

const SECRET = 'a-test-secret-for-sealing-keys-0123456789';

let fake: FakeProvider;
beforeAll(async () => {
  fake = await startFakeProvider();
});
afterAll(async () => {
  await fake.close();
});
beforeEach(() => {
  fake.mode = 'answer';
  fake.contextLength = 200_000;
  fake.requests.length = 0;
});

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
  keys.keyChecks = new UserRateLimit(1_000, 60_000);
  keys.modelLists = new UserRateLimit(1_000, 60_000);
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
  const controller = new AiChatController(chat, w.prisma);
  const send = async (
    userId: string,
    body: Partial<StreamMessageDto>,
    sse = new FakeSse(),
    chatId = ids.chat,
  ) => {
    await controller.stream(
      userId,
      chatId,
      body,
      sse.req as unknown as Request,
      sse as unknown as Response,
    );
    return sse;
  };
  const addKey = () => keys.save(ids.owner, 'compatible', GOOD_KEY, fake.url);
  return { w, store, keys, chat, controller, pdf, send, addKey };
}

const own = { provider: 'compatible', model: 'fake-large' };
const assistantRows = (store: ReturnType<typeof aiStore>) =>
  store.messages.filter((m) => m.role === 'assistant');

describe('the streamed chat route', () => {
  it('is declared once, on a path no chats route uses', () => {
    expect(routesOf(AiChatController)).toEqual(['POST :id/messages/stream']);
    expect(routesOf(ChatsController)).not.toContain('POST :id/messages/stream');
  });

  it('checks the body in plain words', async () => {
    expect(await pipeErrors(StreamMessageDto, { content: '' })).toContain(
      'A message is between 1 and 100,000 characters.',
    );
    expect(
      await pipeErrors(StreamMessageDto, { content: 'x'.repeat(100_001) }),
    ).toContain('A message is between 1 and 100,000 characters.');
    expect(
      await pipeErrors(StreamMessageDto, {
        content: 'hi',
        client_message_id: 'nope',
      }),
    ).toContain('client_message_id must be a UUID.');
    expect(
      await pipeErrors(StreamMessageDto, { content: 'hi', provider: 'evil' }),
    ).toHaveLength(1);
    expect(
      await pipeErrors(StreamMessageDto, {
        regenerate_of: ids.message,
      }),
    ).toEqual([]);
  });
});

describe('streaming an answer with the person’s own key', () => {
  it('sends the events in order and stores both messages and the usage row', async () => {
    const t = setup();
    await t.addKey();
    // The streamed route offers retrieved passages, not whole papers (retrieval-store.ts reads them from Postgres; the stand-in hands one over).
    const findSources = jest.fn().mockResolvedValue([
      {
        label: 'Source 1',
        kind: 'passage',
        pdfId: ids.pdf,
        fileName: 'paper.pdf',
        page: 3,
        text: 'The paper says the answer is 42.',
        start: 10,
        end: 42,
        score: 0.73,
        highlightId: null,
      },
    ]);
    t.chat.findSources = findSources;
    const sse = await t.send(ids.owner, {
      content: 'What does the paper say?',
      ...own,
      client_message_id: '99999999-9999-4999-8999-999999999999',
    });

    expect(sse.headers['content-type']).toBe(
      'text/event-stream; charset=utf-8',
    );
    expect(sse.written[0]).toBe(': open\n\n');
    const events = sse.events();
    expect(events.map((e) => e.event)).toEqual([
      'meta',
      'sources',
      'text',
      'text',
      'text',
      'text',
      'text',
      'usage',
      'done',
    ]);
    const stored = t.store.messages.filter((m) => m.chat_id === ids.chat);
    const question = stored.find(
      (m) => m.content === 'What does the paper say?',
    )!;
    expect(question).toMatchObject({
      role: 'user',
      user_id: ids.owner,
      client_message_id: '99999999-9999-4999-8999-999999999999',
    });
    expect(events[0].data).toMatchObject({
      type: 'meta',
      user_message_id: question.id,
      provider: 'compatible',
      provider_name: 'OpenAI-compatible',
      model: 'fake-large',
      model_name: 'Fake Large',
      source: 'own',
    });
    const text = events
      .filter((e) => e.event === 'text')
      .map((e) => e.data.delta)
      .join('');
    expect(text).toBe('Hello from the fake model.');
    const [reply] = assistantRows(t.store);
    expect(reply).toMatchObject({
      content: 'Hello from the fake model.',
      parent_message_id: question.id,
      status: 'complete',
      model: 'fake-large',
      provider: 'compatible',
      key_source: 'own',
      prompt_tokens: 42,
      completion_tokens: 7,
    });
    expect(events[1].data).toEqual({
      type: 'sources',
      sources: [
        {
          label: 'Source 1',
          kind: 'passage',
          pdf_id: ids.pdf,
          recording_id: null,
          start_ms: null,
          end_ms: null,
          source_file_id: null,
          line_start: null,
          line_end: null,
          file_name: 'paper.pdf',
          page: 3,
          snippet: 'The paper says the answer is 42.',
          start: 10,
          end: 42,
          score: 0.73,
          highlight_id: null,
        },
      ],
    });
    expect(findSources).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: ids.owner,
        chatId: ids.chat,
        question: 'What does the paper say?',
      }),
    );
    expect(events[7].data).toMatchObject({
      input_tokens: 42,
      output_tokens: 7,
      source: 'own',
    });
    expect((events[8].data.assistant_message as { id: string }).id).toBe(
      reply.id,
    );
    // The fake model cites nothing, so the reply is stored with no sources.
    expect(
      (events[8].data.assistant_message as { sources: unknown[] }).sources,
    ).toEqual([]);
    expect(t.store.usage).toEqual([
      expect.objectContaining({
        user_id: ids.owner,
        provider: 'compatible',
        model: 'fake-large',
        input_tokens: 42,
        output_tokens: 7,
        ok: true,
        key_source: 'own',
      }),
    ]);
    // The usage row holds counts only, never what was said.
    expect(JSON.stringify(t.store.usage)).not.toContain('paper');

    // The provider got the instructions, the passages labelled as sources, the earlier question, and the new one, read from the database.
    const sent = fake.requests[0].body.messages;
    expect(sent[0].role).toBe('system');
    expect(sent[0].content).toContain('LaTeX');
    expect(sent[0].content).toContain('Cite with exactly [Source n]');
    expect(sent[1].role).toBe('user');
    expect(sent[1].content).toContain('[Source 1] paper.pdf, page 3');
    expect(sent[1].content).toContain('The paper says the answer is 42.');
    expect(t.pdf.getPDFsForChat).not.toHaveBeenCalled();
    expect(sent[1].content).toContain('An earlier question.');
    expect(sent[1].content).toContain('What does the paper say?');
    expect(sent).toHaveLength(2);
  });

  it('teaches as a tutor when Learn is on, and only then', async () => {
    const t = setup();
    await t.addKey();
    await t.send(ids.owner, {
      content: 'Explain eigenvalues.',
      ...own,
      learn: true,
    });
    // A model that does not say whether it calls tools is offered them: it teaches with the harness's method and its ask tool (learn/learn-tools.ts).
    const learning = fake.requests[0].body.messages[0].content;
    expect(learning).toContain(
      "In Axya, the method's questions and problems are the ask and problem tools",
    );
    const offered = (
      fake.requests[0].body as unknown as {
        tools?: { function: { name: string } }[];
      }
    ).tools?.map((tool) => tool.function.name);
    expect(offered).toEqual(expect.arrayContaining(['ask', 'assessment']));
    await t.send(ids.owner, { content: 'Explain eigenvalues again.', ...own });
    const plain = fake.requests[1].body as unknown as {
      messages: { content: string }[];
      tools?: unknown[];
    };
    expect(plain.messages[0].content).not.toContain(
      'the ask and problem tools',
    );
    expect(plain.tools).toBeUndefined();
    expect(
      await pipeErrors(StreamMessageDto, { content: 'x', learn: 'yes' }),
    ).toContain('Learn is true or false.');
    // Saying it keeps it on the chat; the second message did not say, so it followed the chat and changed nothing.
    expect(t.w.prisma.chat.updateMany).toHaveBeenCalledTimes(1);
    expect(t.w.prisma.chat.updateMany).toHaveBeenCalledWith({
      where: { id: ids.chat, learn: false },
      data: { learn: true },
    });
  });

  it('answers 403 to a reader and 404 to an outsider, storing nothing and calling no provider', async () => {
    const t = setup();
    await t.addKey();
    const before = t.store.messages.length;
    await expect(
      t.send(ids.viewer, { content: 'hi', ...own }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      t.send(ids.stranger, { content: 'hi', ...own }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(t.store.messages).toHaveLength(before);
    expect(fake.requests).toHaveLength(0);
    expect(t.store.usage).toHaveLength(0);
  });

  it('refuses with a plain reason when nothing can answer, before storing anything', async () => {
    const t = setup();
    const before = t.store.messages.length;
    const error = (await t
      .send(ids.owner, { content: 'hi' })
      .catch((e: unknown) => e)) as HttpException;
    expect(error).toBeInstanceOf(HttpException);
    expect(error.getStatus()).toBe(402);
    expect(error.getResponse()).toMatchObject({
      code: 'no_key',
      upgrade: false,
      local_model: true,
      message: 'Add your own API key in AI settings to use the assistant.',
    });
    expect(t.store.messages).toHaveLength(before);
    expect(fake.requests).toHaveLength(0);
  });

  it('does not store a retried message twice, or ask the model again', async () => {
    const t = setup();
    await t.addKey();
    const body = {
      content: 'Only once, please.',
      ...own,
      client_message_id: '88888888-8888-4888-8888-888888888888',
    };
    await t.send(ids.owner, body);
    const error = (await t
      .send(ids.owner, body)
      .catch((e: unknown) => e)) as HttpException;
    expect(error.getStatus()).toBe(409);
    const question = t.store.messages.find(
      (m) => m.content === 'Only once, please.',
    )!;
    expect(error.getResponse()).toMatchObject({
      code: 'duplicate',
      user_message_id: question.id,
      assistant_message_id: assistantRows(t.store)[0].id,
    });
    expect(
      t.store.messages.filter((m) => m.content === 'Only once, please.'),
    ).toHaveLength(1);
    expect(fake.requests).toHaveLength(1);
  });

  it('trims the oldest messages to fit the model and says so', async () => {
    fake.contextLength = 4_000;
    const t = setup();
    await t.addKey();
    for (let i = 0; i < 40; i++)
      t.store.messages.push({
        id: `10000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        chat_id: ids.chat,
        user_id: ids.owner,
        role: i % 2 ? 'assistant' : 'user',
        content: `Message ${i}. ${'x'.repeat(340)}`,
        parent_message_id: null,
        status: 'complete',
        client_message_id: null,
        created_at: new Date(Date.parse('2026-10-01T00:00:00Z') + i * 1_000),
      });
    const sse = await t.send(ids.owner, { content: 'The newest.', ...own });
    const notice = sse.events().find((e) => e.event === 'notice')!;
    expect(notice.data).toMatchObject({ code: 'trimmed', total: 42 });
    const sentCount = notice.data.sent as number;
    expect(sentCount).toBeLessThan(42);
    expect(notice.data.message).toBe(
      `This conversation is longer than Fake Large can read at once, so it saw the last ${sentCount} of 42 messages.`,
    );
    const sent = fake.requests[0].body.messages;
    expect(sent[sent.length - 1]).toEqual({
      role: 'user',
      content: 'An earlier question.\n\n---\n\nThe newest.',
    });
    expect(sent.some((m) => m.content.startsWith('Message 39.'))).toBe(true);
    expect(sent.some((m) => m.content.includes('Message 0.'))).toBe(false);
    expect(sent[1].role).toBe('user');
    expect(sse.events().map((e) => e.event)).toContain('done');
  });

  it('stops the provider when the browser goes away, and keeps what arrived as a stopped reply', async () => {
    fake.mode = 'stall';
    const t = setup();
    await t.addKey();
    const sse = new FakeSse();
    sse.hangUpOn('text');
    const done = t.send(ids.owner, { content: 'Stop me.', ...own }, sse);
    const request = await fake.nextRequest();
    await done;
    await fake.closed(request);
    expect(request.closedEarly).toBe(true);
    const [reply] = assistantRows(t.store);
    expect(reply.status).toBe('stopped');
    expect(reply.content).toMatch(/^Hello/);
    expect(t.store.usage[0]).toMatchObject({ ok: false, key_source: 'own' });
    expect(sse.events().map((e) => e.event)).not.toContain('done');
  });

  it('stores no reply when the browser goes away before any text', async () => {
    fake.mode = 'stall-silent';
    const t = setup();
    await t.addKey();
    const sse = new FakeSse();
    const done = t.send(ids.owner, { content: 'Never mind.', ...own }, sse);
    const request = await fake.nextRequest();
    sse.hangUp();
    await done;
    await fake.closed(request);
    expect(request.closedEarly).toBe(true);
    expect(assistantRows(t.store)).toHaveLength(0);
    expect(
      t.store.messages.find((m) => m.content === 'Never mind.'),
    ).toBeDefined();
  });

  it('keeps a partial answer as failed when the provider drops part way, and says so plainly', async () => {
    fake.mode = 'break';
    const t = setup();
    await t.addKey();
    const sse = await t.send(ids.owner, { content: 'Break.', ...own });
    const events = sse.events();
    const error = events[events.length - 1];
    expect(error.event).toBe('error');
    expect(error.data).toMatchObject({
      code: 'interrupted',
      message:
        'The connection to OpenAI-compatible dropped in the middle of the answer.',
      retryable: true,
    });
    const [reply] = assistantRows(t.store);
    expect(reply).toMatchObject({ status: 'failed', content: 'Hello from' });
    expect((error.data.assistant_message as { id: string }).id).toBe(reply.id);
    expect(t.store.usage[0]).toMatchObject({ ok: false });
  });

  it('never puts the key or the provider’s own words in an error event', async () => {
    fake.mode = 'refuse';
    const t = setup();
    await t.addKey();
    const sse = await t.send(ids.owner, { content: 'Refuse.', ...own });
    const raw = sse.written.join('');
    expect(raw).toContain('event: error');
    expect(raw).not.toContain(GOOD_KEY);
    expect(raw).not.toContain(GOOD_KEY.slice(-12));
    expect(raw).not.toContain(PROVIDER_SECRET_WORDS);
    expect(sse.events().pop()!.data).toMatchObject({
      code: 'refused',
      message:
        'OpenAI-compatible refused the request. Check the model and settings in AI settings.',
      assistant_message: null,
    });
    expect(assistantRows(t.store)).toHaveLength(0);
  });

  it('answers a question again as a new reply beside the old one', async () => {
    const t = setup();
    await t.addKey();
    await t.send(ids.owner, { content: 'Answer twice.', ...own });
    const question = t.store.messages.find(
      (m) => m.content === 'Answer twice.',
    )!;
    const [first] = assistantRows(t.store);
    const count = t.store.messages.length;
    fake.answer = ['A', ' second', ' answer.'];
    const sse = await t.send(ids.owner, {
      regenerate_of: first.id as string,
      ...own,
    });
    fake.answer = ['Hello', ' from', ' the', ' fake', ' model.'];
    expect(t.store.messages).toHaveLength(count + 1);
    const second = assistantRows(t.store)[1];
    expect(second).toMatchObject({
      content: 'A second answer.',
      parent_message_id: question.id,
      status: 'complete',
    });
    expect(sse.events()[0].data).toMatchObject({
      user_message_id: question.id,
      regenerate_of: first.id,
      parent_message_id: question.id,
    });
    const sent = fake.requests[1].body.messages;
    expect(sent[sent.length - 1].role).toBe('user');
    expect(sent[sent.length - 1].content).toContain('Answer twice.');
    expect(JSON.stringify(sent)).not.toContain('Hello from the fake model.');

    // A third question sees only the newest of the two answers.
    await t.send(ids.owner, { content: 'And then?', ...own });
    const third = JSON.stringify(fake.requests[2].body.messages);
    expect(third).toContain('A second answer.');
    expect(third).not.toContain('Hello from the fake model.');
  });

  it('refuses to answer again a message that is not a reply in this chat', async () => {
    const t = setup();
    await t.addKey();
    await expect(
      t.send(ids.owner, { regenerate_of: ids.message, ...own }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(fake.requests).toHaveLength(0);
  });

  it('holds each person to their limits, before storing anything', async () => {
    const t = setup();
    await t.addKey();
    t.chat.limits = [new UserRateLimit(1, 60_000)];
    await t.send(ids.owner, { content: 'One.', ...own });
    const count = t.store.messages.length;
    const error = (await t
      .send(ids.owner, { content: 'Two.', ...own })
      .catch((e: unknown) => e)) as HttpException;
    expect(error.getStatus()).toBe(429);
    expect(error.getResponse()).toMatchObject({ code: 'rate_limited' });
    expect(t.store.messages).toHaveLength(count);
    expect(fake.requests).toHaveLength(1);
  });

  it('uses the platform’s key when Platform AI is on and the plan includes it', async () => {
    const t = setup({
      OPENAI_API_KEY: GOOD_KEY,
      OPENAI_BASE_URL: fake.url,
      OPENAI_CHAT_MODEL: 'fake-large',
      AI_CHAT_PROVIDER: 'openai',
      AI_CHAT_LIVE_IN_DEV: 'true',
    });
    t.store.settings.push({ key: 'platform_ai', value: { enabled: true } });
    const owner = t.store.users.find((u) => u.id === ids.owner)!;
    owner.subscription_tier = 'pro';
    const sse = await t.send(ids.owner, { content: 'On the house.' });
    expect(sse.events()[0].data).toMatchObject({
      source: 'platform',
      provider: 'openai',
      model: 'fake-large',
    });
    expect(assistantRows(t.store)[0]).toMatchObject({
      key_source: 'platform',
    });
    expect(t.store.usage[0]).toMatchObject({ key_source: 'platform' });
  });
});

describe('the local test model', () => {
  it('answers in several chunks without calling anything', async () => {
    const t = setup();
    const sse = await t.send(ids.owner, {
      content: 'Hello there.',
      provider: 'local',
    });
    const events = sse.events();
    expect(events[0].data).toMatchObject({
      source: 'local',
      provider: 'local',
      model_name: 'Local test model',
    });
    expect(events.filter((e) => e.event === 'text').length).toBeGreaterThan(5);
    expect(events.pop()!.event).toBe('done');
    expect(assistantRows(t.store)[0]).toMatchObject({
      status: 'complete',
      key_source: 'local',
      provider: 'local',
    });
    expect(String(assistantRows(t.store)[0].content)).toContain(
      'no model was called',
    );
    expect(t.store.usage[0]).toMatchObject({ key_source: 'local', ok: true });
    expect(fake.requests).toHaveLength(0);
  });

  it('fails on purpose when told to', async () => {
    const t = setup();
    const sse = await t.send(ids.owner, {
      content: 'Please [fail] now.',
      provider: 'local',
    });
    expect(sse.events().pop()!.data).toMatchObject({
      type: 'error',
      code: 'local_failure',
    });
    expect(assistantRows(t.store)[0].status).toBe('failed');
  });

  it('stalls when told to, and is stopped by the browser', async () => {
    const t = setup();
    const sse = new FakeSse();
    sse.on('wrote', (text: string) => {
      if (sse.written.filter((w) => w.startsWith('event: text')).length >= 3)
        setImmediate(() => sse.hangUp());
      return text;
    });
    await t.send(
      ids.owner,
      { content: 'Please [stall].', provider: 'local' },
      sse,
    );
    expect(assistantRows(t.store)[0].status).toBe('stopped');
  });

  it('does not exist in production', async () => {
    const t = setup({ NODE_ENV: 'production' });
    const error = (await t
      .send(ids.owner, { content: 'hi', provider: 'local' })
      .catch((e: unknown) => e)) as HttpException;
    expect(error.getStatus()).toBe(402);
    expect(error.getResponse()).toMatchObject({ local_model: false });
    expect(t.store.messages.filter((m) => m.content === 'hi')).toHaveLength(0);
  });
});

describe('history that fits', () => {
  it('keeps the newest turns that fit, starting with a question', () => {
    const turns: ChatTurn[] = Array.from({ length: 10 }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user',
      content: 'x'.repeat(350),
    }));
    expect(fitHistory(turns, 10_000)).toEqual({ turns, dropped: 0 });
    const some = fitHistory(turns, 330);
    expect(some.turns[0].role).toBe('user');
    expect(some.turns.length).toBeLessThan(10);
    expect(some.dropped).toBe(10 - some.turns.length);
  });

  it('joins turns in a row from the same side', () => {
    expect(
      mergeTurns([
        { role: 'user', content: 'a' },
        { role: 'user', content: 'b' },
        { role: 'assistant', content: 'c' },
      ]),
    ).toEqual([
      { role: 'user', content: 'a\n\n---\n\nb' },
      { role: 'assistant', content: 'c' },
    ]);
  });
});

describe('sources and quotes on the streamed chat', () => {
  const offered = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      label: `Source ${i + 1}`,
      kind: 'passage' as const,
      pdfId: ids.pdf,
      fileName: 'paper.pdf',
      page: i + 2,
      text: `Passage ${i + 1} of the paper, about invariants.`,
      start: i * 100,
      end: i * 100 + 50,
      score: 0.9 - i / 10,
      highlightId: null,
    }));

  it('sends the sources before any text, and the local model cites Source 1 and Source 2', async () => {
    const t = setup();
    t.chat.findSources = jest.fn().mockResolvedValue(offered(3));
    const sse = await t.send(ids.owner, {
      content: 'What are the invariants?',
      provider: 'local',
    });
    const events = sse.events();
    const kinds = events.map((e) => e.event);
    expect(kinds.indexOf('sources')).toBe(1);
    expect(kinds.indexOf('sources')).toBeLessThan(kinds.indexOf('text'));
    expect((events[1].data.sources as unknown[]).length).toBe(3);
    const reply = String(assistantRows(t.store)[0].content);
    expect(reply).toContain('[Source 1]');
    expect(reply).toContain('[Source 2]');
    expect(reply).not.toContain('[Source 3]');
  });

  it('stores the sources the reply cited, in the order it cited them, and returns them in done', async () => {
    const t = setup();
    t.chat.findSources = jest.fn().mockResolvedValue(offered(3));
    const sse = await t.send(ids.owner, {
      content: 'What are the invariants?',
      provider: 'local',
    });
    const [reply] = assistantRows(t.store);
    const createMany = t.w.mocks.messageSource.createMany;
    expect(createMany).toHaveBeenCalledTimes(1);
    const rows = (
      createMany.mock.calls[0][0] as { data: Array<Record<string, unknown>> }
    ).data;
    expect(
      rows.map((r) => [r.label, r.position, r.kind, r.message_id, r.page]),
    ).toEqual([
      ['Source 1', 0, 'cited', reply.id, 2],
      ['Source 2', 1, 'cited', reply.id, 3],
    ]);
    const done = sse.events().pop()!;
    expect(done.event).toBe('done');
    expect(
      (
        done.data.assistant_message as { sources: Array<{ label: string }> }
      ).sources.map((s) => s.label),
    ).toEqual(['Source 1', 'Source 2']);
  });

  it('cites nothing and stores no sources when none were offered', async () => {
    const t = setup();
    t.chat.findSources = jest.fn().mockResolvedValue([]);
    const sse = await t.send(ids.owner, {
      content: 'Hello.',
      provider: 'local',
    });
    expect(sse.events()[1].data).toEqual({ type: 'sources', sources: [] });
    expect(t.w.mocks.messageSource.createMany).not.toHaveBeenCalled();
  });

  it('stores quoted passages with the question, checked against the papers the person may search', async () => {
    const t = setup();
    const checkQuotes = jest.fn().mockResolvedValue([
      {
        kind: 'quote',
        pdfId: ids.pdf,
        fileName: 'paper.pdf',
        page: 5,
        text: 'The quoted lemma.',
        start: 12,
        end: 29,
        score: null,
        highlightId: ids.highlight,
      },
    ]);
    t.chat.checkQuotes = checkQuotes;
    t.chat.findSources = jest.fn().mockResolvedValue([]);
    await t.send(ids.owner, {
      content: 'Explain this.',
      provider: 'local',
      quotes: [
        {
          pdf_id: ids.pdf,
          page: 5,
          text: 'The quoted lemma.',
          highlight_id: ids.highlight,
        },
        { pdf_id: ids.otherPdf, page: 1, text: 'From a chat I cannot read.' },
      ],
    });
    expect(checkQuotes).toHaveBeenCalledWith(
      ids.owner,
      ids.chat,
      expect.any(Array),
    );
    const question = t.store.messages.find(
      (m) => m.content === 'Explain this.',
    )!;
    const rows = (
      t.w.mocks.messageSource.createMany.mock.calls[0][0] as {
        data: Array<Record<string, unknown>>;
      }
    ).data;
    expect(rows).toEqual([
      {
        message_id: question.id,
        position: 0,
        kind: 'quote',
        label: 'Quote 1',
        pdf_id: ids.pdf,
        recording_id: null,
        start_ms: null,
        end_ms: null,
        source_file_id: null,
        line_start: null,
        line_end: null,
        file_name: 'paper.pdf',
        page: 5,
        snippet: 'The quoted lemma.',
        start: 12,
        end: 29,
        score: null,
        highlight_id: ids.highlight,
      },
    ]);
  });

  it('stores a stretch of a transcript quoted with the question, and cites a recording with its times', async () => {
    const t = setup();
    const recording = 'f5f5f5f5-f5f5-45f5-85f5-f5f5f5f5f5f5';
    const span = { id: recording, startMs: 61_000, endMs: 75_500 };
    const checkQuotes = jest.fn().mockResolvedValue([
      {
        kind: 'quote',
        pdfId: '',
        recording: span,
        fileName: 'Seminar on boundary terms',
        page: 0,
        text: 'so the boundary term vanishes',
        start: null,
        end: null,
        score: null,
        highlightId: null,
      },
    ]);
    t.chat.checkQuotes = checkQuotes;
    t.chat.findSources = jest.fn().mockResolvedValue([
      {
        label: 'Source 1',
        kind: 'passage',
        pdfId: '',
        recording: { id: recording, startMs: 750_000, endMs: 778_000 },
        fileName: 'Seminar on boundary terms',
        page: 0,
        text: 'Then we integrate by parts.',
        start: 0,
        end: 0,
        score: 0.6,
        highlightId: null,
      },
    ]);
    const sse = await t.send(ids.owner, {
      content: 'Explain this.',
      provider: 'local',
      quotes: [
        {
          recording_id: recording,
          start_ms: 61_000,
          end_ms: 75_500,
          text: 'so the boundary term vanishes',
        },
      ],
    });
    expect(checkQuotes).toHaveBeenCalledWith(ids.owner, ids.chat, [
      {
        recording_id: recording,
        start_ms: 61_000,
        end_ms: 75_500,
        text: 'so the boundary term vanishes',
      },
    ]);
    const calls = t.w.mocks.messageSource.createMany.mock.calls as [
      { data: Array<Record<string, unknown>> },
    ][];
    expect(calls[0][0].data).toEqual([
      expect.objectContaining({
        kind: 'quote',
        pdf_id: null,
        recording_id: recording,
        start_ms: 61_000,
        end_ms: 75_500,
        page: null,
        file_name: 'Seminar on boundary terms',
        snippet: 'so the boundary term vanishes',
      }),
    ]);
    // The local test model cites the first source it was offered, which is stored with the reply and sent with it.
    expect(calls[1][0].data).toEqual([
      expect.objectContaining({
        kind: 'cited',
        label: 'Source 1',
        pdf_id: null,
        recording_id: recording,
        start_ms: 750_000,
        end_ms: 778_000,
        page: null,
      }),
    ]);
    const done = sse.events().find((e) => e.event === 'done')!;
    expect(
      (done.data.assistant_message as { sources: unknown[] }).sources,
    ).toEqual([
      expect.objectContaining({
        recording_id: recording,
        start_ms: 750_000,
        end_ms: 778_000,
        pdf_id: null,
        page: null,
      }),
    ]);
  });

  it('offers a quoted stretch of a transcript again when the reply is regenerated', async () => {
    const t = setup();
    const findSources = jest.fn().mockResolvedValue([]);
    t.chat.findSources = findSources;
    t.w.mocks.messageSource.findMany.mockResolvedValue([
      {
        pdf_id: null,
        recording_id: 'talk',
        start_ms: 61_000,
        end_ms: 75_500,
        file_name: 'Seminar on boundary terms',
        page: null,
        snippet: 'so the boundary term vanishes',
        start: null,
        end: null,
        highlight_id: null,
      },
    ]);
    await t.send(ids.owner, { content: 'First.', provider: 'local' });
    const [reply] = assistantRows(t.store);
    await t.send(ids.owner, {
      regenerate_of: reply.id as string,
      provider: 'local',
    });
    expect(findSources).toHaveBeenLastCalledWith(
      expect.objectContaining({
        quoted: [
          expect.objectContaining({
            kind: 'quote',
            pdfId: '',
            recording: { id: 'talk', startMs: 61_000, endMs: 75_500 },
            text: 'so the boundary term vanishes',
          }),
        ],
      }),
    );
  });

  it('offers a question’s stored quotes again when its reply is regenerated', async () => {
    const t = setup();
    const findSources = jest.fn().mockResolvedValue([]);
    t.chat.findSources = findSources;
    t.w.mocks.messageSource.findMany.mockResolvedValue([
      {
        pdf_id: ids.pdf,
        file_name: 'paper.pdf',
        page: 5,
        snippet: 'The quoted lemma.',
        start: 1,
        end: 9,
        highlight_id: null,
      },
    ]);
    await t.send(ids.owner, { content: 'First.', provider: 'local' });
    const [reply] = assistantRows(t.store);
    await t.send(ids.owner, {
      regenerate_of: reply.id as string,
      provider: 'local',
    });
    expect(findSources).toHaveBeenLastCalledWith(
      expect.objectContaining({
        quoted: [
          expect.objectContaining({
            kind: 'quote',
            pdfId: ids.pdf,
            page: 5,
            text: 'The quoted lemma.',
          }),
        ],
      }),
    );
  });

  it('checks a quote’s shape in plain words', async () => {
    expect(
      await pipeErrors(StreamMessageDto, {
        content: 'hi',
        quotes: [{ pdf_id: 'nope', page: 0, text: '' }],
      }),
    ).toEqual([
      'Each quoted passage needs its text (1 to 4,000 characters) and where it is from: the id of its PDF and its page number (from 1), the id of its recording and its start and end in milliseconds, or the id of its linked file and its first and last lines.',
    ]);
    expect(
      await pipeErrors(StreamMessageDto, {
        content: 'hi',
        quotes: Array.from({ length: 6 }, () => ({
          pdf_id: ids.pdf,
          page: 1,
          text: 'x',
        })),
      }),
    ).toContain('Send at most 5 quoted passages with one message.');
  });
});
