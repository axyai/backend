import type { ConfigService } from '@nestjs/config';
import type { AiUsageEvent, AiUsageService } from '../ai-usage.service';
import type { PrismaService } from '../../prisma/prisma.service';
import { fuseByMeaning, type PassageRow } from '../retrieval';
import { retrieveSources, storedVectors } from '../retrieval-store';
import {
  EmbeddingError,
  embedTexts,
  embeddingConfig,
  embeddingRequest,
  readEmbeddings,
  type EmbeddingConfig,
} from './embedding-providers';
import { cosine, fromBytes, normalize, toBytes } from './embedding-vectors';
import {
  EmbeddingsService,
  RETRY_WAITS_MS,
  type EmbeddingStore,
  type PassageTable,
  type PendingPassage,
} from './embeddings.service';

/**
 * Embeddings with every provider's HTTP layer faked (no test calls OpenAI, Google, or Voyage), the passages in a list instead of the database, and ranking by meaning checked on rows built by hand.
 */

const env =
  (values: Record<string, string>) =>
  (name: string): string | undefined =>
    values[name];

describe('the embeddings settings', () => {
  it('are off with no provider, an unknown one, or no key', () => {
    expect(embeddingConfig(env({ OPENAI_API_KEY: 'sk-x' }))).toBeNull();
    expect(
      embeddingConfig(
        env({ EMBEDDING_PROVIDER: 'cohere', EMBEDDING_API_KEY: 'k' }),
      ),
    ).toBeNull();
    expect(embeddingConfig(env({ EMBEDDING_PROVIDER: 'voyage' }))).toBeNull();
  });

  it('fall back to the provider’s chat key, and label vectors with provider, model, and size', () => {
    expect(
      embeddingConfig(
        env({ EMBEDDING_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-chat' }),
      ),
    ).toEqual({
      provider: 'openai',
      model: 'text-embedding-3-small',
      key: 'sk-chat',
      dimensions: 1_024,
      tag: 'openai:text-embedding-3-small:1024',
    });
    expect(
      embeddingConfig(
        env({
          EMBEDDING_PROVIDER: 'Gemini',
          GEMINI_API_KEY: 'g-chat',
          EMBEDDING_API_KEY: 'g-own',
        }),
      ),
    ).toMatchObject({
      provider: 'gemini',
      model: 'gemini-embedding-2',
      key: 'g-own',
      tag: 'gemini:gemini-embedding-2:1024',
    });
    expect(
      embeddingConfig(
        env({
          EMBEDDING_PROVIDER: 'voyage',
          EMBEDDING_API_KEY: 'pa-x',
          EMBEDDING_MODEL: 'voyage-4-large',
        }),
      ),
    ).toMatchObject({
      model: 'voyage-4-large',
      dimensions: null,
      tag: 'voyage:voyage-4-large:default',
    });
  });
});

const config = (
  provider: 'openai' | 'gemini' | 'voyage',
  model?: string,
): EmbeddingConfig =>
  embeddingConfig(
    env({
      EMBEDDING_PROVIDER: provider,
      EMBEDDING_API_KEY: 'test-key-never-sent',
      ...(model ? { EMBEDDING_MODEL: model } : {}),
    }),
  )!;

describe('embeddings requests', () => {
  const inputs = [{ text: 'Spectral gaps.', title: 'paper.pdf' }];

  it('asks OpenAI for floats at 1,024 numbers', () => {
    expect(embeddingRequest(config('openai'), inputs, 'document')).toEqual({
      url: 'https://api.openai.com/v1/embeddings',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer test-key-never-sent',
      },
      body: {
        model: 'text-embedding-3-small',
        input: ['Spectral gaps.'],
        encoding_format: 'float',
        dimensions: 1_024,
      },
    });
  });

  it('tells Voyage a question from a passage', () => {
    expect(embeddingRequest(config('voyage'), inputs, 'query').body).toEqual({
      model: 'voyage-4',
      input: ['Spectral gaps.'],
      input_type: 'query',
    });
    expect(
      (
        embeddingRequest(config('voyage'), inputs, 'document').body as {
          input_type: string;
        }
      ).input_type,
    ).toBe('document');
  });

  it('writes gemini-embedding-2’s task as prefixes, and gives gemini-embedding-001 a task type', () => {
    const two = embeddingRequest(config('gemini'), inputs, 'document');
    expect(two.url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-2:batchEmbedContents',
    );
    expect(two.headers['x-goog-api-key']).toBe('test-key-never-sent');
    expect(two.body).toEqual({
      requests: [
        {
          model: 'models/gemini-embedding-2',
          content: {
            parts: [{ text: 'title: paper.pdf | text: Spectral gaps.' }],
          },
          outputDimensionality: 1_024,
        },
      ],
    });
    const question = embeddingRequest(config('gemini'), inputs, 'query')
      .body as {
      requests: Array<{ content: { parts: Array<{ text: string }> } }>;
    };
    expect(question.requests[0].content.parts[0].text).toBe(
      'task: search result | query: Spectral gaps.',
    );
    const old = embeddingRequest(
      config('gemini', 'gemini-embedding-001'),
      inputs,
      'query',
    ).body as { requests: Array<Record<string, unknown>> };
    expect(old.requests[0]).toMatchObject({
      taskType: 'RETRIEVAL_QUERY',
      content: { parts: [{ text: 'Spectral gaps.' }] },
    });
  });

  it('reads each answer in input order, at unit length, with the tokens counted', () => {
    const two = [{ text: 'a' }, { text: 'b' }];
    const openai = readEmbeddings(
      'openai',
      {
        data: [
          { index: 1, embedding: [0, 2] },
          { index: 0, embedding: [3, 4] },
        ],
        usage: { prompt_tokens: 7, total_tokens: 7 },
      },
      two,
    );
    expect(openai.tokens).toBe(7);
    expect(Array.from(openai.vectors[0])).toEqual([
      expect.closeTo(0.6),
      expect.closeTo(0.8),
    ]);
    expect(Array.from(openai.vectors[1])).toEqual([0, 1]);
    const gemini = readEmbeddings(
      'gemini',
      { embeddings: [{ values: [1, 0] }, { values: [0, 5] }] },
      [{ text: 'seven chars' }, { text: 'x' }],
    );
    expect(Array.from(gemini.vectors[1])).toEqual([0, 1]);
    // Gemini's batch answer does not say how many tokens; they are estimated from the text.
    expect(gemini.tokens).toBe(5);
    expect(() =>
      readEmbeddings('voyage', { data: [{ embedding: [1] }] }, two),
    ).toThrow(/1 vectors for 2 texts/);
  });

  it('turns a refusal into a status without reading the provider’s words', async () => {
    const fetch = jest.fn(() =>
      Promise.resolve(
        new Response('{"error":"test-key-never-sent is invalid"}', {
          status: 401,
        }),
      ),
    );
    const error = await embedTexts(config('openai'), [{ text: 'a' }], 'query', {
      fetch: fetch as unknown as typeof globalThis.fetch,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EmbeddingError);
    expect((error as EmbeddingError).status).toBe(401);
    expect((error as EmbeddingError).retryable).toBe(false);
    expect(String((error as Error).message)).not.toContain('test-key');
    expect(new EmbeddingError(429).retryable).toBe(true);
    expect(new EmbeddingError(503).retryable).toBe(true);
  });
});

describe('stored vectors', () => {
  it('round-trip through bytes, four to a number', () => {
    const vector = normalize(Float32Array.from([1, 2, 3, 4]));
    const bytes = toBytes(vector);
    expect(bytes).toHaveLength(16);
    expect(Array.from(fromBytes(bytes)!)).toEqual(Array.from(vector));
    expect(fromBytes(Buffer.alloc(0))).toBeNull();
    expect(fromBytes(Buffer.alloc(6))).toBeNull();
  });

  it('are compared only within one size', () => {
    const a = normalize(Float32Array.from([1, 1]));
    expect(cosine(a, a)).toBeCloseTo(1);
    expect(cosine(a, Float32Array.from([1, 0, 0]))).toBeNull();
  });
});

const row = (
  id: string,
  score: number,
  over: Partial<PassageRow> = {},
): PassageRow => ({
  chunkId: id,
  pdfId: 'paper',
  chatId: 'here',
  fileName: 'paper.pdf',
  page: 1,
  index: Number(id.replace(/\D/g, '')) || 0,
  start: 0,
  end: 10,
  text: id,
  words: 100,
  score,
  ...over,
});
const unit = (...values: number[]) => normalize(Float32Array.from(values));

describe('ranking by meaning', () => {
  const question = unit(1, 0);

  it('fuses the word ranking with the meaning ranking, so a passage near in meaning rises', () => {
    const candidates = [
      row('p1', 0.9),
      row('p2', 0.8),
      row('p3', 0.7),
      row('p4', 0.6),
    ];
    const vectors = new Map([
      ['p1', unit(0, 1)],
      ['p2', unit(1, 0.5)],
      ['p3', unit(1, 0)],
      ['p4', unit(1, 1)],
    ]);
    const fused = fuseByMeaning(candidates, vectors, question);
    // p3 is third by its words and first by meaning; p1 is first by its words and last by meaning.
    expect(fused.map((r) => r.chunkId)).toEqual(['p3', 'p2', 'p1', 'p4']);
    expect(fused.every((r) => r.score > 0 && r.score <= 1)).toBe(true);
    // First in both rankings scores 1.
    const top = fuseByMeaning(
      [row('only', 0.5)],
      new Map([['only', question]]),
      question,
    );
    expect(top[0].score).toBeCloseTo(1);
  });

  it('keeps the word ranking as it is when no candidate has a vector, or none of the same size', () => {
    const candidates = [row('p1', 0.2), row('p2', 0.9)];
    expect(fuseByMeaning(candidates, new Map(), question)).toBe(candidates);
    expect(
      fuseByMeaning(candidates, new Map([['p1', unit(1, 0, 0)]]), question),
    ).toBe(candidates);
  });

  it('ranks a passage not yet embedded by its words alone', () => {
    const fused = fuseByMeaning(
      [row('p1', 0.9), row('p2', 0.1)],
      new Map([['p2', question]]),
      question,
    );
    // p1: 1/61 from words; p2: 1/62 from words and 1/61 from meaning.
    expect(fused.map((r) => r.chunkId)).toEqual(['p2', 'p1']);
  });
});

describe('retrieval with an embeddings provider', () => {
  /** A store answering the three full-text searches and the stored-vector reads; it records each query and its values. */
  function db(vectors: Record<string, Float32Array>) {
    const queries: Array<{ sql: string; values: unknown[] }> = [];
    const paper = (id: string, score: number, index: number) => ({
      chunk_id: id,
      pdf_id: 'paper',
      chat_id: 'here',
      file_name: 'paper.pdf',
      page_number: 1,
      chunk_index: index,
      start: index * 10,
      end: index * 10 + 9,
      text: `Passage ${id}`,
      word_count: 100,
      score,
    });
    const $queryRaw = jest.fn(
      (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join('?');
        queries.push({ sql, values });
        if (sql.includes('SELECT id, embedding FROM pdf_chunks')) {
          const ids = values[0] as string[];
          return Promise.resolve(
            ids
              .filter((id) => vectors[id])
              .map((id) => ({ id, embedding: toBytes(vectors[id]) })),
          );
        }
        if (
          sql.includes('FROM pdf_chunks') &&
          sql.includes('websearch_to_tsquery')
        )
          return Promise.resolve([
            paper('near-word', 0.9, 1),
            paper('far-word', 0.8, 5),
            paper('near-meaning', 0.3, 9),
          ]);
        return Promise.resolve([]);
      },
    );
    const store = {
      $queryRaw,
      chat: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ project_id: null, project: null }),
      },
    };
    return { store: store as never, queries };
  }

  const question = unit(1, 0);
  const vectors = {
    'near-word': unit(0, 1),
    'far-word': unit(-1, 0.2),
    'near-meaning': unit(1, 0.05),
  };

  it('widens the candidates, reads their vectors in the question’s space, and offers the passage nearest in meaning first', async () => {
    const { store, queries } = db(vectors);
    const embedQuestion = jest
      .fn()
      .mockResolvedValue({ vector: question, tag: 'openai:m:1024' });
    const sources = await retrieveSources(store, {
      userId: 'me',
      chatId: 'here',
      question: 'Which mixing bound holds?',
      meaning: { embedQuestion },
    });
    expect(embedQuestion).toHaveBeenCalledWith('Which mixing bound holds?');
    const search = queries.filter((q) =>
      q.sql.includes('websearch_to_tsquery'),
    );
    expect(search.length).toBeGreaterThan(0);
    for (const q of search) expect(q.values[q.values.length - 1]).toBe(200);
    const read = queries.find((q) =>
      q.sql.includes('SELECT id, embedding FROM pdf_chunks'),
    )!;
    expect(read.sql).toContain('embedding_model = ?');
    expect(read.values).toContain('openai:m:1024');
    // By its words alone it would be last, behind far-word.
    expect(sources.map((s) => s.text)).toEqual([
      'Passage near-word',
      'Passage near-meaning',
      'Passage far-word',
    ]);
  });

  it('is the full-text search exactly when there is no provider, or the question cannot be embedded', async () => {
    const plain = db(vectors);
    const without = await retrieveSources(plain.store, {
      userId: 'me',
      chatId: 'here',
      question: 'Which mixing bound holds?',
    });
    for (const q of plain.queries.filter((q) =>
      q.sql.includes('websearch_to_tsquery'),
    ))
      expect(q.values[q.values.length - 1]).toBe(40);
    expect(plain.queries.some((q) => q.sql.includes('embedding'))).toBe(false);
    expect(without.map((s) => s.text)).toEqual([
      'Passage near-word',
      'Passage far-word',
      'Passage near-meaning',
    ]);

    const failing = db(vectors);
    const failed = await retrieveSources(failing.store, {
      userId: 'me',
      chatId: 'here',
      question: 'Which mixing bound holds?',
      meaning: { embedQuestion: () => Promise.reject(new Error('down')) },
    });
    expect(failed.map((s) => s.text)).toEqual(without.map((s) => s.text));
  });

  it('reads each kind of passage’s vectors from its own table', async () => {
    const queries: string[] = [];
    const $queryRaw = jest.fn((strings: TemplateStringsArray) => {
      queries.push(strings.join('?'));
      return Promise.resolve([]);
    });
    await storedVectors(
      { $queryRaw } as never,
      [
        row('a', 1),
        row('b', 1, { recording: { id: 'r', startMs: 0, endMs: 1 } }),
        row('c', 1, { file: { id: 'f', lineStart: 1, lineEnd: 2 } }),
      ],
      'tag',
    );
    expect(queries.map((q) => q.match(/FROM (\w+)/)![1]).sort()).toEqual([
      'pdf_chunks',
      'recording_passages',
      'source_passages',
    ]);
  });
});

describe('the embeddings worker', () => {
  /** Passages in memory, by table, each with its label and vector. */
  function memoryStore(
    passages: Partial<Record<PassageTable, PendingPassage[]>>,
  ) {
    const labels = new Map<
      string,
      { tag: string; vector: Float32Array | null }
    >();
    const store: EmbeddingStore = {
      pending: (table, tag, limit) =>
        Promise.resolve(
          (passages[table] ?? [])
            .filter((p) => labels.get(p.id)?.tag !== tag)
            .slice(0, limit),
        ),
      save: (_table, tag, rows) => {
        for (const r of rows) labels.set(r.id, { tag, vector: r.vector });
        return Promise.resolve();
      },
      progress: (tag) =>
        Promise.resolve({
          passages: Object.values(passages).flat().length,
          embedded: [...labels.values()].filter((l) => l.tag === tag).length,
        }),
    };
    return { store, labels };
  }

  function worker(
    values: Record<string, string>,
    answers: Array<(body: { input: string[] }) => Response>,
  ) {
    const usage: AiUsageEvent[] = [];
    const service = new EmbeddingsService(
      { get: (name: string) => values[name] } as unknown as ConfigService,
      {} as PrismaService,
      {
        record: (event: AiUsageEvent) => {
          usage.push(event);
          return Promise.resolve();
        },
      } as unknown as AiUsageService,
    );
    const bodies: Array<{ input: string[] }> = [];
    service.fetch = jest.fn((_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(init!.body as string) as { input: string[] };
      bodies.push(body);
      const next = answers.shift();
      if (!next) throw new Error('No more fake answers');
      return Promise.resolve(next(body));
    });
    const waits: number[] = [];
    service.wait = (ms) => {
      waits.push(ms);
      return Promise.resolve();
    };
    return { service, usage, bodies, waits };
  }

  const live = {
    NODE_ENV: 'production',
    EMBEDDING_PROVIDER: 'openai',
    EMBEDDING_API_KEY: 'test-key-never-sent',
  };
  const vectorsFor = (body: { input: string[] }) =>
    new Response(
      JSON.stringify({
        data: body.input.map((_, index) => ({ index, embedding: [1, index] })),
        usage: { prompt_tokens: 30, total_tokens: 30 },
      }),
      { status: 200 },
    );
  const passage = (
    id: string,
    owner = 'ada',
    text = `Text of ${id}`,
  ): PendingPassage => ({
    id,
    text,
    title: 'paper.pdf',
    owner,
  });

  it('does nothing without a provider, or outside production unless AI_CHAT_LIVE_IN_DEV=true', async () => {
    for (const values of [
      { NODE_ENV: 'production' },
      { ...live, NODE_ENV: 'development' },
    ]) {
      const { service } = worker(values, []);
      const { store } = memoryStore({ pdf_chunks: [passage('a')] });
      service.store = store;
      expect(await service.step()).toBe(false);
      expect(service.meaningFor('ada')).toBeNull();
      expect(service.fetch).not.toHaveBeenCalled();
    }
    const dev = worker(
      { ...live, NODE_ENV: 'development', AI_CHAT_LIVE_IN_DEV: 'true' },
      [vectorsFor],
    );
    dev.service.store = memoryStore({ pdf_chunks: [passage('a')] }).store;
    expect(await dev.service.step()).toBe(true);
  });

  it('embeds papers, then recordings, then linked files, labels each vector, and counts the call for each person by their share', async () => {
    const { service, usage, bodies } = worker(live, [vectorsFor, vectorsFor]);
    const { store, labels } = memoryStore({
      pdf_chunks: [
        passage('a', 'ada', 'x'.repeat(30)),
        passage('b', 'emmy', 'x'.repeat(10)),
      ],
      source_passages: [passage('c', 'ada')],
    });
    service.store = store;
    await service.drain();
    expect(bodies.map((b) => b.input.length)).toEqual([2, 1]);
    expect(labels.get('a')?.tag).toBe('openai:text-embedding-3-small:1024');
    expect(Array.from(labels.get('b')!.vector!)).toEqual([
      expect.closeTo(Math.SQRT1_2),
      expect.closeTo(Math.SQRT1_2),
    ]);
    expect(usage.slice(0, 2)).toEqual([
      expect.objectContaining({
        userId: 'ada',
        inputTokens: 23,
        keySource: 'platform',
        provider: 'openai',
        model: 'text-embedding-3-small',
        ok: true,
      }),
      expect.objectContaining({ userId: 'emmy', inputTokens: 8 }),
    ]);
    expect(await service.progress()).toMatchObject({
      passages: 3,
      embedded: 3,
      live: true,
    });
  });

  it('embeds again what was embedded with another model', async () => {
    const { service } = worker(
      { ...live, EMBEDDING_MODEL: 'text-embedding-3-large' },
      [vectorsFor],
    );
    const { store, labels } = memoryStore({ pdf_chunks: [passage('a')] });
    labels.set('a', {
      tag: 'openai:text-embedding-3-small:1024',
      vector: unit(1),
    });
    service.store = store;
    expect(await service.step()).toBe(true);
    expect(labels.get('a')?.tag).toBe('openai:text-embedding-3-large:1024');
  });

  it('waits and tries again while the provider is limiting requests, then leaves it to the next sweep', async () => {
    const limited = () => new Response('', { status: 429 });
    const { service, waits, usage } = worker(live, [limited, vectorsFor]);
    const { store, labels } = memoryStore({ pdf_chunks: [passage('a')] });
    service.store = store;
    await service.drain();
    expect(waits).toEqual([RETRY_WAITS_MS[0]]);
    expect(labels.get('a')?.vector).not.toBeNull();
    expect(usage.map((u) => u.ok)).toEqual([false, true]);

    const always = worker(
      live,
      Array.from({ length: 4 }, () => limited),
    );
    const stuck = memoryStore({ pdf_chunks: [passage('a')] });
    always.service.store = stuck.store;
    await always.service.drain();
    expect(always.waits).toEqual(RETRY_WAITS_MS);
    expect(stuck.labels.size).toBe(0);
  });

  it('stops at once when the key is refused', async () => {
    const { service, waits } = worker(live, [
      () => new Response('', { status: 401 }),
    ]);
    service.store = memoryStore({ pdf_chunks: [passage('a')] }).store;
    await service.drain();
    expect(waits).toEqual([]);
  });

  it('sends a refused batch one passage at a time, and sets aside the one still refused', async () => {
    const refuse = () => new Response('', { status: 400 });
    const { service } = worker(live, [refuse, vectorsFor, refuse]);
    const { store, labels } = memoryStore({
      pdf_chunks: [
        passage('good'),
        passage('bad'),
        passage('empty', 'ada', '  '),
      ],
    });
    service.store = store;
    await service.drain();
    expect(labels.get('good')?.vector).not.toBeNull();
    expect(labels.get('bad')).toEqual({
      tag: 'openai:text-embedding-3-small:1024',
      vector: null,
    });
    expect(labels.get('empty')?.vector).toBeNull();
  });

  it('embeds a question once, counts it for the person who asked, and answers null when the provider fails', async () => {
    const { service, usage } = worker(live, [
      vectorsFor,
      () => new Response('', { status: 500 }),
    ]);
    const meaning = service.meaningFor('ada')!;
    const first = await meaning.embedQuestion('Which bound?');
    const again = await meaning.embedQuestion('Which bound?');
    expect(first?.tag).toBe('openai:text-embedding-3-small:1024');
    expect(again?.vector).toBe(first?.vector);
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({ userId: 'ada', inputTokens: 30 });
    expect(await meaning.embedQuestion('Another one?')).toBeNull();
    expect(usage[1]).toMatchObject({ ok: false });
  });
});
