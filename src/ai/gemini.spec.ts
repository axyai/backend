import type { ConfigService } from '@nestjs/config';
import type { PDFService } from '../modules/pdf/pdf.service';
import {
  AiChatService,
  ChatFailure,
  type ChatRoute,
  type Meter,
} from './ai-chat.service';
import type { AiKeysService } from './ai-keys.service';
import type { AiUsageService } from './ai-usage.service';
import type { PlatformAiService } from './platform-ai.service';
import {
  GeminiError,
  geminiRequest,
  readChunk,
  sseData,
  streamGemini,
  type GeminiCall,
} from './gemini';
import { PROVIDERS, normalizeModels, rankModels } from './ai-providers';

/**
 * Gemini's own API, with its HTTP layer faked: no test calls Google. Each fake answer is a Response whose body streams server-sent events cut at awkward places, as a network cuts them.
 */

const KEY = 'AIza-fake-gemini-key-0123456789';
const BASE = 'https://generativelanguage.googleapis.com/v1beta';

const call = (over: Partial<GeminiCall> = {}): GeminiCall => ({
  key: KEY,
  baseUrl: BASE,
  model: 'gemini-4-hydrogen',
  system: 'Answer from the sources.',
  messages: [
    { role: 'user', content: 'What is a spectral gap?' },
    { role: 'assistant', content: 'The distance between eigenvalues.' },
    { role: 'user', content: 'And why does it matter?' },
  ],
  maxOutputTokens: 2_048,
  temperature: 0.4,
  ...over,
});

const event = (payload: unknown) => `data: ${JSON.stringify(payload)}\r\n\r\n`;

/** A streamed body from these strings, sent in pieces of `size` bytes so events and lines are cut in the middle. */
function body(text: string, size = 7): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  let at = 0;
  return new ReadableStream({
    pull(controller) {
      if (at >= bytes.length) return controller.close();
      controller.enqueue(bytes.slice(at, at + size));
      at += size;
    },
  });
}

const answer = [
  event({
    candidates: [
      {
        content: {
          role: 'model',
          parts: [{ text: 'Weighing the eigenvalues…', thought: true }],
        },
      },
    ],
  }),
  event({
    candidates: [{ content: { role: 'model', parts: [{ text: 'It sets ' }] } }],
    usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 2 },
  }),
  event({
    candidates: [
      {
        content: { role: 'model', parts: [{ text: 'how fast a walk mixes.' }] },
        finishReason: 'STOP',
      },
    ],
    usageMetadata: {
      promptTokenCount: 120,
      candidatesTokenCount: 9,
      thoughtsTokenCount: 30,
      totalTokenCount: 159,
    },
  }),
].join('');

interface Seen {
  url: string;
  init: RequestInit;
}

/** A fetch that answers each call with the next of `responses`, and records what it was asked. */
function fakeFetch(...responses: Array<() => Response>) {
  const seen: Seen[] = [];
  const fn = jest.fn((url: string, init?: RequestInit) => {
    seen.push({ url, init: init ?? {} });
    const next = responses.shift();
    if (!next) throw new Error('No more fake responses');
    return Promise.resolve(next());
  });
  return { fetch: fn as unknown as typeof fetch, seen };
}

const ok =
  (text = answer) =>
  () =>
    new Response(body(text), {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    });
const refused = (status: number, error: Record<string, unknown>) => () =>
  new Response(JSON.stringify({ error }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

describe('Gemini requests', () => {
  it('streams from streamGenerateContent with SSE, the key in a header, and the prompt in Gemini’s shape', () => {
    const request = geminiRequest(call());
    expect(request.url).toBe(
      `${BASE}/models/gemini-4-hydrogen:streamGenerateContent?alt=sse`,
    );
    expect(request.url).not.toContain(KEY);
    expect(request.headers['x-goog-api-key']).toBe(KEY);
    expect(request.body).toEqual({
      systemInstruction: { parts: [{ text: 'Answer from the sources.' }] },
      contents: [
        { role: 'user', parts: [{ text: 'What is a spectral gap?' }] },
        {
          role: 'model',
          parts: [{ text: 'The distance between eigenvalues.' }],
        },
        { role: 'user', parts: [{ text: 'And why does it matter?' }] },
      ],
      generationConfig: { maxOutputTokens: 2_048, temperature: 0.4 },
    });
  });

  it('leaves out a temperature the person did not set, and a "models/" prefix in the id', () => {
    const request = geminiRequest(
      call({ temperature: null, model: 'models/gemini-3.8-flash' }),
    );
    expect(request.url).toContain('/models/gemini-3.8-flash:');
    expect(request.body.generationConfig).toEqual({ maxOutputTokens: 2_048 });
  });
});

describe('reading Gemini’s stream', () => {
  it('joins events cut anywhere, and skips lines that are not data', async () => {
    const text = `: keep-alive\n\nevent: message\n${event({ a: 1 })}${event({ b: 2 })}data: {"c":3}`;
    for (const size of [1, 3, 64]) {
      const out: string[] = [];
      for await (const data of sseData(body(text, size))) out.push(data);
      expect(out.map((d) => JSON.parse(d) as unknown)).toEqual([
        { a: 1 },
        { b: 2 },
        { c: 3 },
      ]);
    }
  });

  it('streams the text but never the thinking, and counts thinking as output', () => {
    expect(
      readChunk({
        candidates: [
          {
            content: {
              parts: [{ text: 'hidden', thought: true }, { text: 'shown' }],
            },
          },
        ],
        usageMetadata: {
          promptTokenCount: 10,
          candidatesTokenCount: 4,
          thoughtsTokenCount: 6,
        },
      }),
    ).toEqual({
      text: 'shown',
      blocked: null,
      usage: { inputTokens: 10, outputTokens: 10 },
      // The parts as they came, thinking too, for a round trip that must send them back; no function was called.
      parts: [{ text: 'hidden', thought: true }, { text: 'shown' }],
      calls: [],
    });
  });

  it('says when the prompt or the answer was blocked', () => {
    expect(
      readChunk({ promptFeedback: { blockReason: 'SAFETY' } }).blocked,
    ).toBe('SAFETY');
    expect(
      readChunk({ candidates: [{ finishReason: 'PROHIBITED_CONTENT' }] })
        .blocked,
    ).toBe('PROHIBITED_CONTENT');
    expect(
      readChunk({ candidates: [{ finishReason: 'MAX_TOKENS' }] }).blocked,
    ).toBeNull();
  });
});

describe('streaming an answer from Gemini', () => {
  it('sends one request and streams the text, with the last usage it was told', async () => {
    const { fetch, seen } = fakeFetch(ok());
    const pieces: string[] = [];
    const result = await streamGemini(call(), (d) => pieces.push(d), {
      signal: new AbortController().signal,
      idleMs: 5_000,
      fetch,
    });
    expect(pieces.join('')).toBe('It sets how fast a walk mixes.');
    expect(result).toMatchObject({
      usage: { inputTokens: 120, outputTokens: 39 },
      blocked: null,
      calls: [],
    });
    expect(seen).toHaveLength(1);
    expect(seen[0].init.method).toBe('POST');
    expect(JSON.parse(seen[0].init.body as string)).toEqual(
      geminiRequest(call()).body,
    );
  });

  it('reads an unknown key (400, API_KEY_INVALID) as the 401 other providers send', async () => {
    const { fetch } = fakeFetch(
      refused(400, {
        code: 400,
        message: 'API key not valid. Please pass a valid API key.',
        status: 'INVALID_ARGUMENT',
        details: [{ reason: 'API_KEY_INVALID' }],
      }),
    );
    const error = await streamGemini(call(), () => undefined, {
      signal: new AbortController().signal,
      idleMs: 5_000,
      fetch,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GeminiError);
    expect((error as GeminiError).status).toBe(401);
  });

  it('tries once more after a rate limit or a server error, then gives up', async () => {
    const quota = refused(429, { code: 429, status: 'RESOURCE_EXHAUSTED' });
    const once = fakeFetch(quota, ok());
    const pieces: string[] = [];
    await streamGemini(call(), (d) => pieces.push(d), {
      signal: new AbortController().signal,
      idleMs: 5_000,
      fetch: once.fetch,
    });
    expect(once.seen).toHaveLength(2);
    expect(pieces.join('')).toContain('walk mixes');

    const down = refused(503, { code: 503, status: 'UNAVAILABLE' });
    const twice = fakeFetch(down, down);
    const error = await streamGemini(call(), () => undefined, {
      signal: new AbortController().signal,
      idleMs: 5_000,
      fetch: twice.fetch,
    }).catch((e: unknown) => e);
    expect((error as GeminiError).status).toBe(503);
    expect(twice.seen).toHaveLength(2);
  });

  it('gives up on a stream that goes quiet', async () => {
    const stalled = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                event({
                  candidates: [{ content: { parts: [{ text: 'Half' }] } }],
                }),
              ),
            );
          },
        }),
        { status: 200 },
      );
    const { fetch } = fakeFetch(stalled);
    const error = await streamGemini(call(), () => undefined, {
      signal: new AbortController().signal,
      idleMs: 50,
      fetch,
    }).catch((e: unknown) => e);
    expect((error as Error).name).toBe('TimeoutError');
  });
});

describe('Gemini in the chat', () => {
  const chat = () => {
    const config = { get: () => undefined } as unknown as ConfigService;
    return new AiChatService(
      config,
      {} as never,
      {} as AiUsageService,
      {} as AiKeysService,
      {} as PlatformAiService,
      {} as PDFService,
    );
  };
  const route: ChatRoute = {
    source: 'platform',
    provider: 'gemini',
    model: 'gemini-4-hydrogen',
    modelName: 'Gemini 4 Hydrogen',
    credentials: {
      provider: 'gemini',
      key: KEY,
      baseUrl: PROVIDERS.gemini.baseUrl!,
      guarded: false,
      local: false,
    },
    contextTokens: null,
    maxOutputTokens: 1_000,
    temperature: null,
    systemNote: null,
  };
  const prompt = {
    system: 'Be brief.',
    messages: [{ role: 'user' as const, content: 'Hello' }],
  };

  it('goes through Gemini’s own API and counts the call and its tokens', async () => {
    const service = chat();
    const { fetch, seen } = fakeFetch(ok());
    service.geminiFetch = fetch;
    const meter: Meter = { requests: 0, inputTokens: 0, outputTokens: 0 };
    let text = '';
    await service.streamModel(
      route,
      prompt,
      (d) => (text += d),
      new AbortController().signal,
      meter,
    );
    expect(seen[0].url).toContain(':streamGenerateContent?alt=sse');
    expect(text).toBe('It sets how fast a walk mixes.');
    expect(meter).toEqual({ requests: 1, inputTokens: 120, outputTokens: 39 });
  });

  it('turns a blocked answer into a refusal, and Google’s errors into the chat’s plain sentences', async () => {
    const service = chat();
    service.geminiFetch = fakeFetch(
      ok(event({ promptFeedback: { blockReason: 'SAFETY' } })),
    ).fetch;
    const meter: Meter = { requests: 0, inputTokens: 0, outputTokens: 0 };
    const blocked = await service
      .streamModel(
        route,
        prompt,
        () => undefined,
        new AbortController().signal,
        meter,
      )
      .catch((e: unknown) => e);
    expect(blocked).toBeInstanceOf(ChatFailure);
    expect((blocked as ChatFailure).code).toBe('refusal');

    const describe = (error: GeminiError) =>
      service.describe(error, 'Google Gemini', { ...route, source: 'own' });
    expect(
      describe(new GeminiError(401, { message: '', reason: 'API_KEY_INVALID' }))
        .code,
    ).toBe('key_refused');
    expect(
      describe(
        new GeminiError(400, {
          message:
            'The input token count (2000000) exceeds the maximum number of tokens allowed (1048576).',
          reason: 'INVALID_ARGUMENT',
        }),
      ).code,
    ).toBe('context');
    expect(
      describe(new GeminiError(429, { message: '', reason: null })).code,
    ).toBe('rate_limited');
    const words = describe(
      new GeminiError(400, { message: `secret ${KEY}`, reason: null }),
    ).message;
    expect(words).not.toContain(KEY);
  });
});

describe('Gemini’s model list', () => {
  it('drops models that cannot generate text or are not chat, and suggests the newest flagship and fast models', () => {
    const models = rankModels(
      'gemini',
      normalizeModels('gemini', {
        models: [
          {
            name: 'models/gemini-4-carbon',
            displayName: 'Gemini 4 Carbon',
            inputTokenLimit: 1_048_576,
            outputTokenLimit: 65_536,
            supportedGenerationMethods: ['generateContent'],
          },
          {
            name: 'models/gemini-4-hydrogen',
            displayName: 'Gemini 4 Hydrogen',
            supportedGenerationMethods: ['generateContent'],
          },
          {
            name: 'models/gemini-3.8-flash',
            supportedGenerationMethods: ['generateContent'],
          },
          {
            name: 'models/gemini-3.8-live',
            supportedGenerationMethods: ['generateContent'],
          },
          {
            name: 'models/gemini-embedding-2',
            supportedGenerationMethods: ['embedContent'],
          },
        ],
      }),
    );
    expect(models.map((m) => [m.id, m.suggested ?? null])).toEqual([
      ['gemini-4-carbon', 'flagship'],
      ['gemini-4-hydrogen', 'fast'],
      ['gemini-3.8-flash', null],
    ]);
    expect(models[0]).toMatchObject({
      contextTokens: 1_048_576,
      maxOutputTokens: 65_536,
    });
  });
});
