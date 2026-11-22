/**
 * The embeddings providers retrieval can use, chosen by the operators with EMBEDDING_PROVIDER: OpenAI (text-embedding-3-small or -large), Google Gemini (gemini-embedding-2, or gemini-embedding-001), and Voyage (voyage-4 and its family). EMBEDDING_MODEL names another model of that provider, and EMBEDDING_API_KEY its key; without one, the provider's chat key is used (OPENAI_API_KEY, GEMINI_API_KEY), and Voyage, which has none, embeds nothing. With no provider set, nothing here is called and retrieval is full-text search alone.
 *
 * Each request is written with fetch as the providers document it, and every vector comes back at unit length (embedding-vectors.ts), so a cosine is a dot product. Where a model can shorten its vectors (OpenAI's text-embedding-3 models, Gemini's), they are asked for at 1,024 numbers, which keeps a passage's vector at 4 KB; Voyage's default is already 1,024. A passage and a question are embedded differently where the provider tells them apart: Voyage's `input_type`, Gemini's task type (gemini-embedding-001) or its written prefixes (gemini-embedding-2, which takes no task type).
 */
import { normalize } from './embedding-vectors';

export const EMBEDDING_PROVIDERS = ['openai', 'gemini', 'voyage'] as const;
export type EmbeddingProviderId = (typeof EMBEDDING_PROVIDERS)[number];

export const DEFAULT_EMBEDDING_MODELS: Record<EmbeddingProviderId, string> = {
  openai: 'text-embedding-3-small',
  gemini: 'gemini-embedding-2',
  voyage: 'voyage-4',
};

/** The size asked for where a model can shorten its vectors. */
export const EMBEDDING_DIMENSIONS = 1_024;

/** The most texts sent in one request: under every provider's limit (Gemini takes 100 a batch, OpenAI 2,048, Voyage 1,000), and small enough that a failed batch costs little. */
export const EMBED_BATCH = 64;

export interface EmbeddingConfig {
  provider: EmbeddingProviderId;
  model: string;
  key: string;
  /** The size asked for, or null for the model's own. */
  dimensions: number | null;
  /** What a stored vector is labelled with: provider, model, and size. A passage whose label differs (another model, another size) is embedded again rather than compared with vectors of another space. */
  tag: string;
}

/** The embeddings setup from the environment, or null when there is none: no EMBEDDING_PROVIDER, one this server does not know, or no key for it. */
export function embeddingConfig(
  read: (name: string) => string | undefined,
): EmbeddingConfig | null {
  const get = (name: string) => read(name)?.trim() || '';
  const provider = get('EMBEDDING_PROVIDER').toLowerCase();
  if (!(EMBEDDING_PROVIDERS as readonly string[]).includes(provider))
    return null;
  const id = provider as EmbeddingProviderId;
  const model = get('EMBEDDING_MODEL') || DEFAULT_EMBEDDING_MODELS[id];
  const fallback =
    id === 'openai'
      ? get('OPENAI_API_KEY')
      : id === 'gemini'
        ? get('GEMINI_API_KEY')
        : '';
  const key = get('EMBEDDING_API_KEY') || fallback;
  if (!key) return null;
  const dimensions =
    id === 'gemini' || (id === 'openai' && /^text-embedding-3/.test(model))
      ? EMBEDDING_DIMENSIONS
      : null;
  return {
    provider: id,
    model,
    key,
    dimensions,
    tag: `${id}:${model}:${dimensions ?? 'default'}`,
  };
}

/** What is embedded: passages to be searched, or the question searching them. */
export type EmbedKind = 'document' | 'query';

/** One text to embed, with the title of what it is from where the provider uses one. */
export interface EmbedInput {
  text: string;
  title?: string | null;
}

export interface EmbedResult {
  vectors: Float32Array[];
  /** Tokens the provider counted, or an estimate where it does not say. */
  tokens: number;
}

/** A provider's refusal, with its status, shaped like the chat's provider errors. The provider's words are never kept. */
export class EmbeddingError extends Error {
  constructor(readonly status: number) {
    super(`Embeddings request failed with HTTP ${status}`);
    this.name = 'EmbeddingError';
  }
  /** Worth trying again later: a rate limit or the provider's own trouble. */
  get retryable(): boolean {
    return this.status === 408 || this.status === 429 || this.status >= 500;
  }
}

const OPENAI_URL = 'https://api.openai.com/v1/embeddings';
const GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta';
const VOYAGE_URL = 'https://api.voyageai.com/v1/embeddings';

/** The request for a batch: where it goes, its headers (with the key), and its body. */
export function embeddingRequest(
  config: EmbeddingConfig,
  inputs: EmbedInput[],
  kind: EmbedKind,
): { url: string; headers: Record<string, string>; body: unknown } {
  const json = { 'Content-Type': 'application/json' };
  if (config.provider === 'openai')
    return {
      url: OPENAI_URL,
      headers: { ...json, Authorization: `Bearer ${config.key}` },
      body: {
        model: config.model,
        input: inputs.map((i) => i.text),
        encoding_format: 'float',
        ...(config.dimensions ? { dimensions: config.dimensions } : {}),
      },
    };
  if (config.provider === 'voyage')
    return {
      url: VOYAGE_URL,
      headers: { ...json, Authorization: `Bearer ${config.key}` },
      body: {
        model: config.model,
        input: inputs.map((i) => i.text),
        input_type: kind,
        ...(config.dimensions ? { output_dimension: config.dimensions } : {}),
      },
    };
  // gemini-embedding-001 takes a task type; gemini-embedding-2 takes none and reads the task from written prefixes instead.
  const model = config.model.replace(/^models\//, '');
  const prefixed = !/embedding-001$/.test(model);
  const text = (input: EmbedInput) =>
    !prefixed
      ? input.text
      : kind === 'query'
        ? `task: search result | query: ${input.text}`
        : `title: ${input.title?.trim() || 'none'} | text: ${input.text}`;
  return {
    url: `${GEMINI_URL}/models/${encodeURIComponent(model)}:batchEmbedContents`,
    headers: { ...json, 'x-goog-api-key': config.key },
    body: {
      requests: inputs.map((input) => ({
        model: `models/${model}`,
        content: { parts: [{ text: text(input) }] },
        ...(prefixed
          ? {}
          : {
              taskType:
                kind === 'query' ? 'RETRIEVAL_QUERY' : 'RETRIEVAL_DOCUMENT',
            }),
        ...(config.dimensions
          ? { outputDimensionality: config.dimensions }
          : {}),
      })),
    },
  };
}

/** A provider's answer as unit vectors in the order of the inputs, and the tokens it counted. Throws when it does not hold one vector per input. */
export function readEmbeddings(
  provider: EmbeddingProviderId,
  payload: unknown,
  inputs: EmbedInput[],
): EmbedResult {
  const body = payload as {
    data?: Array<{ embedding?: unknown; index?: number }>;
    embeddings?: Array<{ values?: unknown }>;
    usage?: { prompt_tokens?: number; total_tokens?: number };
    usageMetadata?: { promptTokenCount?: number };
  };
  let raw: unknown[];
  if (provider === 'gemini')
    raw = (body?.embeddings ?? []).map((e) => e?.values);
  else {
    const rows = [...(body?.data ?? [])];
    // Both say each vector's place; they are put back in it rather than trusted to be in order.
    if (rows.every((r) => typeof r?.index === 'number'))
      rows.sort((a, b) => a.index! - b.index!);
    raw = rows.map((r) => r?.embedding);
  }
  if (raw.length !== inputs.length)
    throw new Error(
      `The embeddings provider returned ${raw.length} vectors for ${inputs.length} texts.`,
    );
  const vectors = raw.map((values) => {
    if (
      !Array.isArray(values) ||
      !values.length ||
      values.some((v) => typeof v !== 'number' || !Number.isFinite(v))
    )
      throw new Error(
        'The embeddings provider returned a vector that is not one.',
      );
    return normalize(Float32Array.from(values as number[]));
  });
  const counted =
    body?.usage?.total_tokens ??
    body?.usage?.prompt_tokens ??
    body?.usageMetadata?.promptTokenCount;
  return {
    vectors,
    tokens:
      typeof counted === 'number' && counted > 0
        ? counted
        : inputs.reduce((sum, i) => sum + Math.ceil(i.text.length / 3.5), 0),
  };
}

/** Embeds a batch of texts with the configured provider. Rejects with an EmbeddingError when the provider refuses, or with the fetch's error when it cannot be reached. */
export async function embedTexts(
  config: EmbeddingConfig,
  inputs: EmbedInput[],
  kind: EmbedKind,
  options: { fetch?: typeof fetch; signal?: AbortSignal } = {},
): Promise<EmbedResult> {
  if (inputs.length === 0) return { vectors: [], tokens: 0 };
  const request = embeddingRequest(config, inputs, kind);
  const response = await (options.fetch ?? fetch)(request.url, {
    method: 'POST',
    headers: request.headers,
    body: JSON.stringify(request.body),
    signal: options.signal ?? AbortSignal.timeout(60_000),
    redirect: 'manual',
  });
  if (!response.ok) {
    // The body is dropped unread: it may echo the key, and it never reaches anyone.
    await response.body?.cancel().catch(() => undefined);
    throw new EmbeddingError(response.status);
  }
  return readEmbeddings(config.provider, await response.json(), inputs);
}
