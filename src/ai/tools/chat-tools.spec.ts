import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ConfigService } from '@nestjs/config';
import {
  AiChatService,
  MAX_TOOL_ROUNDS,
  type ChatRoute,
  type Meter,
  type ToolKit,
} from '../ai-chat.service';
import { ChatToolbox, describeCall, MAX_TOOL_TEXT } from './chat-tools';
import { validImages } from '../chat-images';
import { geminiRequest } from '../gemini';
import {
  STORED_OUTPUT_CHARS,
  withTools,
  type StoredToolCall,
} from './tools-format';
import { blockJson, inertBlocks } from '../stored-block';
import { storedForModel } from '../web/grounding-format';

/* Three fakes on loopback ports, closed after: an MCP server like sheaf's (a bearer token, JSON answers, one session id), an OpenAI-compatible model, and an Anthropic model; each model asks for a tool once, then answers from what it got back. */

const TOKEN = 'test-mcp-token';
const read = (req: IncomingMessage) =>
  new Promise<string>((resolve) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    req.on('end', () => resolve(body));
  });
const listen = (server: Server) =>
  new Promise<string>((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`),
    ),
  );
const close = (server: Server) =>
  new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });

type Rpc = { id?: number; method: string; params?: Record<string, unknown> };
const mcpCalls: Rpc[] = [];
let mcpHuge = false;
let rejectTools = false;
const mcp = createServer((req, res) => {
  void read(req).then((raw) => {
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      res.writeHead(401).end();
      return;
    }
    const rpc = JSON.parse(raw) as Rpc;
    mcpCalls.push(rpc);
    if (rpc.id === undefined) {
      res.writeHead(202).end();
      return;
    }
    const answer = (result: unknown) => {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Mcp-Session-Id': 'session-1',
      });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
    };
    if (rpc.method === 'initialize')
      return answer({
        protocolVersion: '2025-06-18',
        capabilities: {},
        instructions: 'Use these tools for the graph.',
      });
    if (rpc.method === 'tools/list')
      return answer({
        tools: [
          {
            name: 'search_papers',
            description: 'Find arXiv papers.',
            inputSchema: {
              type: 'object',
              properties: { query: { type: 'string' } },
              required: ['query'],
            },
          },
        ],
      });
    if (rpc.method === 'tools/call') {
      const args = (rpc.params?.arguments ?? {}) as { query?: string };
      if (args.query === 'bad')
        return answer({
          content: [{ type: 'text', text: '"bad" is not a query.' }],
          isError: true,
        });
      const hits = [
        {
          arxiv_id: '1905.04435',
          title: 'Effective counting of simple closed geodesics',
        },
        { arxiv_id: '2606.24836', title: 'Lengths of simple closed geodesics' },
      ];
      return answer({
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: {
          mode: 'hybrid',
          hits,
          ...(mcpHuge ? { pad: 'x'.repeat(MAX_TOOL_TEXT * 2) } : {}),
        },
      });
    }
    answer({});
  });
});

/* OpenAI-compatible: the first request streams a tool call in pieces; once the history holds the tool's answer, it streams text. */
const openaiBodies: Array<{
  messages: Array<{
    role: string;
    content?: string | null;
    tool_calls?: unknown[];
  }>;
  tools?: unknown[];
  tool_choice?: string;
}> = [];
const sse = (payload: unknown) => `data: ${JSON.stringify(payload)}\n\n`;
const openai = createServer((req, res) => {
  void read(req).then((raw) => {
    const body = JSON.parse(raw) as (typeof openaiBodies)[number];
    openaiBodies.push(body);
    if (rejectTools && body.tools) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: 'This model does not support tools.' },
        }),
      );
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const chunk = (
      delta: Record<string, unknown>,
      finish: string | null = null,
    ) =>
      res.write(
        sse({
          id: 'c',
          object: 'chat.completion.chunk',
          created: 1,
          model: 'fake',
          choices: [{ index: 0, delta, finish_reason: finish }],
        }),
      );
    const answered = body.messages.some((m) => m.role === 'tool');
    if (!answered) {
      chunk({ content: 'Let me look.' });
      chunk({
        tool_calls: [
          {
            index: 0,
            id: 'call_1',
            type: 'function',
            function: { name: 'sheaf_search_papers', arguments: '' },
          },
        ],
      });
      chunk({
        tool_calls: [
          { index: 0, function: { arguments: '{"query": "simple ' } },
        ],
      });
      chunk({
        tool_calls: [
          { index: 0, function: { arguments: 'closed geodesics"}' } },
        ],
      });
      chunk({}, 'tool_calls');
    } else {
      chunk({ content: 'See arXiv:1905.04435.' });
      chunk({}, 'stop');
    }
    res.write(
      sse({
        id: 'c',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'fake',
        choices: [],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }),
    );
    res.end('data: [DONE]\n\n');
  });
});

/* Anthropic: the same, in the Messages API's stream of events. */
const anthropicBodies: Array<{
  messages: Array<{ role: string; content: unknown }>;
  tools?: unknown[];
  tool_choice?: { type: string };
}> = [];
const anthropic = createServer((req, res) => {
  void read(req).then((raw) => {
    const body = JSON.parse(raw) as (typeof anthropicBodies)[number];
    anthropicBodies.push(body);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const event = (type: string, data: Record<string, unknown>) =>
      res.write(
        `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`,
      );
    const answered = body.messages.some(
      (m) =>
        Array.isArray(m.content) &&
        (m.content as Array<{ type: string }>).some(
          (b) => b.type === 'tool_result',
        ),
    );
    event('message_start', {
      message: {
        id: 'm',
        type: 'message',
        role: 'assistant',
        model: 'claude-fake',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 12, output_tokens: 0 },
      },
    });
    event('content_block_start', {
      index: 0,
      content_block: { type: 'text', text: '' },
    });
    event('content_block_delta', {
      index: 0,
      delta: {
        type: 'text_delta',
        text: answered
          ? 'Eskin, Mirzakhani, and Mohammadi (arXiv:1905.04435).'
          : 'Searching.',
      },
    });
    event('content_block_stop', { index: 0 });
    if (!answered) {
      event('content_block_start', {
        index: 1,
        content_block: {
          type: 'tool_use',
          id: 'toolu_1',
          name: 'sheaf_search_papers',
          input: {},
        },
      });
      event('content_block_delta', {
        index: 1,
        delta: { type: 'input_json_delta', partial_json: '{"query":' },
      });
      event('content_block_delta', {
        index: 1,
        delta: {
          type: 'input_json_delta',
          partial_json: '"counting geodesics"}',
        },
      });
      event('content_block_stop', { index: 1 });
    }
    event('message_delta', {
      delta: {
        stop_reason: answered ? 'end_turn' : 'tool_use',
        stop_sequence: null,
      },
      usage: { output_tokens: 7 },
    });
    event('message_stop', {});
    res.end();
  });
});

let urls: { mcp: string; openai: string; anthropic: string };
beforeAll(async () => {
  urls = {
    mcp: await listen(mcp),
    openai: await listen(openai),
    anthropic: await listen(anthropic),
  };
});
afterAll(async () => {
  await Promise.all([close(mcp), close(openai), close(anthropic)]);
});
beforeEach(() => {
  mcpCalls.length = 0;
  openaiBodies.length = 0;
  anthropicBodies.length = 0;
  mcpHuge = false;
  rejectTools = false;
});

const toolbox = (token = TOKEN) =>
  ChatToolbox.fromEnv(
    (key) =>
      ({ SHEAF_MCP_URL: `${urls.mcp}/mcp`, SHEAF_MCP_TOKEN: token })[key],
  )!;

describe('the toolbox over an MCP server', () => {
  it('is absent when no server is configured', () => {
    expect(ChatToolbox.fromEnv(() => undefined)).toBeNull();
  });

  it('lists the server’s tools under the server’s name, after initializing once', async () => {
    const box = toolbox();
    const tools = await box.tools();
    expect(tools.map((t) => t.name)).toEqual(['sheaf_search_papers']);
    await box.tools();
    expect(mcpCalls.filter((c) => c.method === 'initialize')).toHaveLength(1);
    expect(mcpCalls.filter((c) => c.method === 'tools/list')).toHaveLength(1);
    expect(box.instructions).toMatch(/arXiv/);
  });

  it('runs a call and says what it found in one line', async () => {
    const outcome = await toolbox().run('sheaf_search_papers', {
      query: 'geodesics',
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.summary).toBe('2 papers');
    expect(JSON.parse(outcome.text)).toMatchObject({
      hits: [{ arxiv_id: '1905.04435' }, {}],
    });
    expect(mcpCalls.find((c) => c.method === 'tools/call')?.params).toEqual({
      name: 'search_papers',
      arguments: { query: 'geodesics' },
    });
  });

  it('turns a tool’s own error, an unknown tool, and a refused token into answers, never throws', async () => {
    const box = toolbox();
    expect(
      await box.run('sheaf_search_papers', { query: 'bad' }),
    ).toMatchObject({ ok: false, summary: '"bad" is not a query.' });
    expect(await box.run('sheaf_nothing', {})).toMatchObject({
      ok: false,
      summary: 'There is no tool named sheaf_nothing.',
    });
    expect(await toolbox('wrong-token').tools()).toEqual([]);
  });

  it('cuts a long answer so it cannot fill the model’s window', async () => {
    mcpHuge = true;
    const outcome = await toolbox().run('sheaf_search_papers', {
      query: 'geodesics',
    });
    expect(outcome.text.length).toBeLessThan(MAX_TOOL_TEXT + 200);
    expect(outcome.text).toMatch(/cut at 16,000 characters/);
  });

  it('describes a call for the reader', () => {
    expect(
      describeCall('sheaf_search_papers', { query: 'hyperbolic surfaces' }),
    ).toBe('“hyperbolic surfaces”');
    expect(describeCall('sheaf_browse', { category: 'math.AG' })).toBe(
      'The newest in math.AG',
    );
    expect(toolbox().titleOf('sheaf_get_paper')).toBe('Read a paper’s record');
  });
});

describe('the tool loop', () => {
  const service = () =>
    new AiChatService(
      { get: () => undefined } as unknown as ConfigService,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
  const route = (
    provider: 'compatible' | 'anthropic',
    baseUrl: string,
  ): ChatRoute => ({
    source: 'own',
    provider,
    model: provider === 'anthropic' ? 'claude-fake' : 'fake-model',
    modelName: 'Fake',
    credentials: {
      provider,
      key: 'sk-test',
      baseUrl,
      guarded: false,
      local: false,
    },
    contextTokens: null,
    maxOutputTokens: 500,
    temperature: null,
    systemNote: null,
    tools: true,
  });
  const kitFor = async (
    runs: Array<{ name: string; args: Record<string, unknown> }>,
  ): Promise<ToolKit> => {
    const box = toolbox();
    return {
      tools: await box.tools(),
      maxRounds: MAX_TOOL_ROUNDS,
      run: async ({ name, args }) => {
        runs.push({ name, args });
        const outcome = await box.run(name, args);
        return { text: outcome.text, isError: !outcome.ok };
      },
    };
  };
  const prompt = {
    system: 'You answer.',
    messages: [
      {
        role: 'user' as const,
        content: 'Who counted simple closed geodesics?',
      },
    ],
  };

  it('calls a tool through an OpenAI-compatible model and answers from its result', async () => {
    const runs: Array<{ name: string; args: Record<string, unknown> }> = [];
    let text = '';
    const meter: Meter = { requests: 0, inputTokens: 0, outputTokens: 0 };
    await service().streamModel(
      route('compatible', `${urls.openai}/v1`),
      prompt,
      (d) => (text += d),
      new AbortController().signal,
      meter,
      await kitFor(runs),
    );
    expect(runs).toEqual([
      {
        name: 'sheaf_search_papers',
        args: { query: 'simple closed geodesics' },
      },
    ]);
    expect(text).toBe('Let me look.See arXiv:1905.04435.');
    expect(meter.requests).toBe(2);
    expect(openaiBodies[0].tools).toHaveLength(1);
    expect(openaiBodies[0].tool_choice).toBe('auto');
    const second = openaiBodies[1].messages;
    expect(second.at(-2)).toMatchObject({
      role: 'assistant',
      content: 'Let me look.',
      tool_calls: [{ id: 'call_1' }],
    });
    expect(second.at(-1)).toMatchObject({
      role: 'tool',
      tool_call_id: 'call_1',
    });
  });

  it('calls a tool through Claude and answers from its result', async () => {
    const runs: Array<{ name: string; args: Record<string, unknown> }> = [];
    let text = '';
    const meter: Meter = { requests: 0, inputTokens: 0, outputTokens: 0 };
    await service().streamModel(
      route('anthropic', urls.anthropic),
      prompt,
      (d) => (text += d),
      new AbortController().signal,
      meter,
      await kitFor(runs),
    );
    expect(runs).toEqual([
      { name: 'sheaf_search_papers', args: { query: 'counting geodesics' } },
    ]);
    expect(text).toBe(
      'Searching.Eskin, Mirzakhani, and Mohammadi (arXiv:1905.04435).',
    );
    expect(meter.requests).toBe(2);
    expect(anthropicBodies[0].tool_choice).toEqual({ type: 'auto' });
    const last = anthropicBodies[1].messages.at(-1) as {
      role: string;
      content: Array<{ type: string; tool_use_id: string }>;
    };
    expect(last.role).toBe('user');
    expect(last.content[0]).toMatchObject({
      type: 'tool_result',
      tool_use_id: 'toolu_1',
    });
  });

  it('stops offering calls after the last round, so the model must answer', async () => {
    const runs: Array<{ name: string; args: Record<string, unknown> }> = [];
    const kit = { ...(await kitFor(runs)), maxRounds: 0 };
    let text = '';
    await service().streamModel(
      route('compatible', `${urls.openai}/v1`),
      prompt,
      (d) => (text += d),
      new AbortController().signal,
      { requests: 0, inputTokens: 0, outputTokens: 0 },
      kit,
    );
    expect(openaiBodies[0].tool_choice).toBe('none');
    expect(runs).toEqual([]);
    expect(openaiBodies).toHaveLength(1);
  });

  it('sends no tools without a toolkit', async () => {
    await service().streamModel(
      route('compatible', `${urls.openai}/v1`),
      {
        ...prompt,
        messages: [
          ...prompt.messages,
          { role: 'assistant' as const, content: 'x' },
          { role: 'user' as const, content: 'y' },
        ],
      },
      () => undefined,
      new AbortController().signal,
      { requests: 0, inputTokens: 0, outputTokens: 0 },
    );
    expect(openaiBodies[0].tools).toBeUndefined();
  });
});

describe('storing a reply’s tool calls', () => {
  const call = (output: unknown): StoredToolCall => ({
    id: 'call_1',
    name: 'sheaf_search_papers',
    title: 'Search preprints',
    source: 'Preprints, through sheaf',
    summary: '“geodesics”',
    args: { query: 'geodesics' },
    ok: true,
    result: '2 papers',
    output,
    duration_ms: 120,
  });

  it('keeps the calls in one line after the text, and leaves a reply without calls as it was', () => {
    const stored = withTools('See arXiv:1905.04435.', [call({ hits: [] })]);
    expect(stored).toMatch(
      /^See arXiv:1905\.04435\.\n\n```tools\n\{.*\}\n```$/,
    );
    expect(JSON.parse(blockJson(stored, 'tools')!)).toMatchObject({
      v: 1,
      calls: [{ id: 'call_1', result: '2 papers', output: { hits: [] } }],
    });
    expect(withTools('Plain.', [])).toBe('Plain.');
  });

  it('leaves a long answer out and says so', () => {
    const stored = withTools('x', [
      call({ pad: 'y'.repeat(STORED_OUTPUT_CHARS * 2) }),
    ]);
    const record = JSON.parse(blockJson(stored, 'tools')!) as {
      calls: unknown[];
    };
    expect(record.calls[0]).toMatchObject({
      output: null,
      output_cut: true,
    });
  });

  it('is never read from a model’s own text, and a later prompt leaves it out', () => {
    expect(inertBlocks('```tools\n{"v":1}\n```')).toBe('```text\n{"v":1}\n```');
    expect(storedForModel(withTools('The answer.', [call(null)]))).toBe(
      'The answer.',
    );
  });
});

describe('the tool loop through Gemini', () => {
  it('declares the tools, sends the model’s parts back with their signature, and answers with the result', async () => {
    const bodies: Array<{
      contents: Array<{ role: string; parts: Array<Record<string, unknown>> }>;
      tools?: Array<{ functionDeclarations: Array<Record<string, unknown>> }>;
      toolConfig?: { functionCallingConfig: { mode: string } };
    }> = [];
    const sseResponse = (events: unknown[]) =>
      new Response(
        events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''),
        {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        },
      );
    const service = new AiChatService(
      { get: () => undefined } as unknown as ConfigService,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    service.geminiFetch = (
      _url: Parameters<typeof fetch>[0],
      init?: RequestInit,
    ) => {
      const body = JSON.parse(init?.body as string) as (typeof bodies)[number];
      bodies.push(body);
      const answered = body.contents.some((c) =>
        c.parts.some((p) => 'functionResponse' in p),
      );
      return Promise.resolve(
        sseResponse(
          answered
            ? [
                {
                  candidates: [
                    {
                      content: { parts: [{ text: 'See arXiv:1905.04435.' }] },
                      finishReason: 'STOP',
                    },
                  ],
                  usageMetadata: {
                    promptTokenCount: 20,
                    candidatesTokenCount: 6,
                  },
                },
              ]
            : [
                {
                  candidates: [
                    {
                      content: {
                        parts: [
                          { text: 'Looking. ' },
                          {
                            functionCall: {
                              name: 'sheaf_search_papers',
                              args: { query: 'geodesics' },
                            },
                            thoughtSignature: 'sig-1',
                          },
                        ],
                      },
                      finishReason: 'STOP',
                    },
                  ],
                  usageMetadata: {
                    promptTokenCount: 10,
                    candidatesTokenCount: 3,
                  },
                },
              ],
        ),
      );
    };
    const box = toolbox();
    const runs: string[] = [];
    const kit: ToolKit = {
      tools: await box.tools(),
      maxRounds: MAX_TOOL_ROUNDS,
      run: async ({ name, args }) => {
        runs.push(name);
        const outcome = await box.run(name, args);
        return { text: outcome.text, isError: !outcome.ok };
      },
    };
    let text = '';
    const meter: Meter = { requests: 0, inputTokens: 0, outputTokens: 0 };
    await service.streamModel(
      {
        source: 'own',
        provider: 'gemini',
        model: 'gemini-fake',
        modelName: 'Gemini',
        credentials: {
          provider: 'gemini',
          key: 'k',
          baseUrl: 'https://gemini.invalid/v1beta',
          guarded: false,
          local: false,
        },
        contextTokens: null,
        maxOutputTokens: 500,
        temperature: null,
        systemNote: null,
        tools: true,
      },
      {
        system: 'You answer.',
        messages: [{ role: 'user', content: 'Who counted geodesics?' }],
      },
      (d) => (text += d),
      new AbortController().signal,
      meter,
      kit,
    );
    expect(runs).toEqual(['sheaf_search_papers']);
    expect(text).toBe('Looking. See arXiv:1905.04435.');
    expect(meter).toEqual({ requests: 2, inputTokens: 30, outputTokens: 9 });
    expect(bodies[0].tools?.[0].functionDeclarations[0]).toMatchObject({
      name: 'sheaf_search_papers',
      parametersJsonSchema: { type: 'object' },
    });
    expect(bodies[0].toolConfig?.functionCallingConfig.mode).toBe('AUTO');
    const [, model, answer] = bodies[1].contents;
    expect(model.role).toBe('model');
    expect(model.parts[1]).toMatchObject({
      functionCall: { name: 'sheaf_search_papers' },
      thoughtSignature: 'sig-1',
    });
    expect(answer.parts[0]).toMatchObject({
      functionResponse: {
        name: 'sheaf_search_papers',
        response: { output: { hits: [{ arxiv_id: '1905.04435' }, {}] } },
      },
    });
  });
});

describe('tool servers from AXYA_MCP_SERVERS', () => {
  const env = (servers: unknown, extra: Record<string, string> = {}) =>
    ChatToolbox.fromEnv(
      (key) =>
        ({
          AXYA_MCP_SERVERS:
            typeof servers === 'string' ? servers : JSON.stringify(servers),
          ...extra,
        })[key],
    );

  it('reads every server, prefixes each one’s tools with its name, and uses a server’s own instructions when none are configured', async () => {
    const box = env(
      [{ name: 'thry', title: 'Thry', url: `${urls.mcp}/mcp`, token: TOKEN }],
      { SHEAF_MCP_URL: `${urls.mcp}/mcp`, SHEAF_MCP_TOKEN: TOKEN },
    )!;
    const names = (await box.tools()).map((tool) => tool.name);
    expect(names).toEqual(['thry_search_papers', 'sheaf_search_papers']);
    expect(box.sourceOf('thry_search_papers')).toBe('Thry, through thry');
    expect(box.instructions).toMatch(
      /^Use these tools for the graph\.\n\nYou can search the preprints/,
    );
  });

  it('leaves out an entry it cannot use, and keeps the first of a name used twice', async () => {
    const box = env([
      { name: 'Bad Name', url: `${urls.mcp}/mcp` },
      { name: 'nourl' },
      { name: 'thry', url: `${urls.mcp}/mcp`, token: TOKEN },
      { name: 'thry', url: 'http://127.0.0.1:1/mcp' },
    ])!;
    expect((await box.tools()).map((tool) => tool.name)).toEqual([
      'thry_search_papers',
    ]);
  });

  it('is absent when the list is not JSON or names nothing usable', () => {
    expect(env('not json')).toBeNull();
    expect(env([{ name: 'x y' }])).toBeNull();
  });
});

describe('images with a question', () => {
  const png = Buffer.from('fake-png-bytes').toString('base64');
  const prompt = {
    system: 'You answer.',
    messages: [
      {
        role: 'user' as const,
        content: 'What does this show?',
        images: [{ mediaType: 'image/png' as const, data: png }],
      },
    ],
  };
  const service = () =>
    new AiChatService(
      { get: () => undefined } as unknown as ConfigService,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
  const route = (
    provider: 'compatible' | 'anthropic',
    baseUrl: string,
  ): ChatRoute => ({
    source: 'own',
    provider,
    model: 'm',
    modelName: 'M',
    credentials: { provider, key: 'k', baseUrl, guarded: false, local: false },
    contextTokens: null,
    maxOutputTokens: 100,
    temperature: null,
    systemNote: null,
  });

  it('checks them: at most four, of the image types, in base64 of a bounded size', () => {
    expect(validImages([{ media_type: 'image/png', data: png }])).toBe(true);
    expect(validImages([{ media_type: 'application/pdf', data: png }])).toBe(
      false,
    );
    expect(
      validImages([{ media_type: 'image/png', data: 'not base64!' }]),
    ).toBe(false);
    expect(
      validImages(
        Array.from({ length: 5 }, () => ({
          media_type: 'image/png',
          data: png,
        })),
      ),
    ).toBe(false);
  });

  it('sends them to an OpenAI-compatible model as image parts before the text', async () => {
    await service().streamModel(
      route('compatible', `${urls.openai}/v1`),
      prompt,
      () => undefined,
      new AbortController().signal,
      { requests: 0, inputTokens: 0, outputTokens: 0 },
    );
    const user = openaiBodies[0].messages[1] as unknown as {
      content: Array<{
        type: string;
        image_url?: { url: string };
        text?: string;
      }>;
    };
    expect(user.content).toEqual([
      { type: 'image_url', image_url: { url: `data:image/png;base64,${png}` } },
      { type: 'text', text: 'What does this show?' },
    ]);
  });

  it('sends them to Claude as base64 image blocks before the text', async () => {
    await service().streamModel(
      route('anthropic', urls.anthropic),
      prompt,
      () => undefined,
      new AbortController().signal,
      { requests: 0, inputTokens: 0, outputTokens: 0 },
    );
    expect(anthropicBodies[0].messages[0].content).toEqual([
      {
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data: png },
      },
      { type: 'text', text: 'What does this show?' },
    ]);
  });
});

describe('images with a question, to Gemini', () => {
  it('go before the text as inline data', () => {
    const request = geminiRequest({
      key: 'k',
      baseUrl: 'https://g.invalid/v1beta',
      model: 'g',
      system: '',
      messages: [
        {
          role: 'user',
          content: 'What is this?',
          images: [{ mediaType: 'image/jpeg', data: 'AAAA' }],
        },
      ],
      maxOutputTokens: 10,
      temperature: null,
    });
    expect(
      (request.body.contents as Array<{ parts: unknown[] }>)[0].parts,
    ).toEqual([
      { inlineData: { mimeType: 'image/jpeg', data: 'AAAA' } },
      { text: 'What is this?' },
    ]);
  });
});

describe('a model that does not take tools', () => {
  it('is asked again without them, and answers', async () => {
    rejectTools = true;
    const box = toolbox();
    const kit: ToolKit = {
      tools: await box.tools(),
      maxRounds: MAX_TOOL_ROUNDS,
      run: () => Promise.resolve({ text: '', isError: false }),
    };
    let text = '';
    await new AiChatService(
      { get: () => undefined } as unknown as ConfigService,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    ).streamModel(
      {
        source: 'own',
        provider: 'compatible',
        model: 'm',
        modelName: 'M',
        credentials: {
          provider: 'compatible',
          key: 'k',
          baseUrl: `${urls.openai}/v1`,
          guarded: false,
          local: false,
        },
        contextTokens: null,
        maxOutputTokens: 100,
        temperature: null,
        systemNote: null,
        tools: null,
      },
      { system: 'x', messages: [{ role: 'user', content: 'Hi' }] },
      (d) => (text += d),
      new AbortController().signal,
      { requests: 0, inputTokens: 0, outputTokens: 0 },
      kit,
    );
    expect(openaiBodies.map((b) => Boolean(b.tools))).toEqual([true, false]);
    expect(text).toBe('Let me look.');
  });
});
