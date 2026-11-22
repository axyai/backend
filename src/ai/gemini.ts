/**
 * Google Gemini through its own API, `models/{model}:streamGenerateContent?alt=sse` on generativelanguage.googleapis.com, for the platform's GEMINI_API_KEY and for a person's own Gemini key. Written with fetch, as the model lists are (ai-keys.service.ts), so no SDK is added for one provider. The key goes in the `x-goog-api-key` header, never in the URL, so it is not in any log of addresses.
 *
 * With tools, each function the model may call is declared with its JSON schema as is (`parametersJsonSchema`), its calls arrive as `functionCall` parts, and the round trip that answers them sends the model's parts back exactly as they came (a part may carry a `thoughtSignature` the next request must return) followed by one `functionResponse` per call; the chat's loop (ai-chat.service.ts, streamGeminiRoute) does the rounds.
 *
 * The prompt is shaped the way Gemini reads it: the instructions as `systemInstruction`, the turns as `contents` with the roles `user` and `model`. Each server-sent event is one `GenerateContentResponse`; its text parts are streamed, a part marked `thought` (the model's own reasoning, sent only when asked for) never is, and its `usageMetadata` (which grows with the answer) is read from the last event that has it. Google answers a key it does not know with 400 and API_KEY_INVALID, so that is turned into the 401 every other provider sends, and the chat's `describe` says the same sentence for all of them.
 */

/** What one call needs: the key, the API's base (…/v1beta), the model, and the prompt. */
export interface GeminiCall {
  key: string;
  baseUrl: string;
  model: string;
  system: string;
  /** The turns; a turn's images (a question's) go before its text as inline data. */
  messages: Array<{
    role: 'user' | 'assistant';
    content: string;
    images?: { mediaType: string; data: string }[];
  }>;
  maxOutputTokens: number;
  temperature: number | null;
  /** Functions the model may call, and whether it may call them this round (NONE on the last round of a loop). */
  tools?: Array<{
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  }>;
  toolMode?: 'AUTO' | 'NONE';
  /** Turns after `messages`, as Gemini's own `contents` entries: the model's parts with its calls, and the answers to them. */
  extra?: GeminiContent[];
}

/** One entry of Gemini's `contents`. */
export interface GeminiContent {
  role: 'user' | 'model';
  parts: Array<Record<string, unknown>>;
}

/** A function the model called: its name, its arguments, and the id Gemini gave the call, when it gave one. */
export interface GeminiFunctionCall {
  name: string;
  args: Record<string, unknown>;
  id?: string;
}

/** What one call used, as Gemini counts it: thinking is billed as output, so it is counted with it. */
export interface GeminiUsage {
  inputTokens: number;
  outputTokens: number;
}

/** Why Gemini stopped without an answer it would give: the prompt or the answer was blocked. Null when it was not. */
export type GeminiBlock = string | null;

/** A refused request, shaped like the SDKs' errors (`status`, and the provider's words under `error.message`, which are read only to tell an overlong prompt from other refusals and never shown). */
export class GeminiError extends Error {
  constructor(
    readonly status: number,
    readonly error: { message: string; reason: string | null },
  ) {
    super(`HTTP ${status}`);
    this.name = 'GeminiError';
  }
}

/** The endpoint and body of one streamed call. */
export function geminiRequest(call: GeminiCall): {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
} {
  const base = call.baseUrl.replace(/\/+$/, '');
  const model = call.model.replace(/^models\//, '');
  return {
    url: `${base}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
    headers: {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      'x-goog-api-key': call.key,
    },
    body: {
      ...(call.system
        ? { systemInstruction: { parts: [{ text: call.system }] } }
        : {}),
      contents: [
        ...call.messages.map((turn) => ({
          role: turn.role === 'assistant' ? 'model' : 'user',
          parts: [
            ...(turn.images ?? []).map((image) => ({
              inlineData: { mimeType: image.mediaType, data: image.data },
            })),
            { text: turn.content },
          ],
        })),
        ...(call.extra ?? []),
      ],
      ...(call.tools?.length
        ? {
            tools: [
              {
                functionDeclarations: call.tools.map((tool) => ({
                  name: tool.name,
                  description: tool.description,
                  parametersJsonSchema: tool.parameters,
                })),
              },
            ],
            toolConfig: {
              functionCallingConfig: { mode: call.toolMode ?? 'AUTO' },
            },
          }
        : {}),
      generationConfig: {
        maxOutputTokens: call.maxOutputTokens,
        ...(call.temperature !== null ? { temperature: call.temperature } : {}),
      },
    },
  };
}

/** The finish reasons that mean the answer was stopped for its content, not for its length or because it was done. */
const BLOCKED_FINISH = new Set([
  'SAFETY',
  'RECITATION',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'IMAGE_SAFETY',
]);

interface StreamChunk {
  candidates?: Array<{
    content?: {
      parts?: Array<{
        text?: unknown;
        thought?: unknown;
        functionCall?: { name?: unknown; args?: unknown; id?: unknown };
      }>;
    };
    finishReason?: string;
  }>;
  promptFeedback?: { blockReason?: string };
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
  };
}

/** Reads one event's JSON: the text to stream, the usage so far, a block when there is one, the model's parts as they came, and the functions it called. */
export function readChunk(chunk: StreamChunk): {
  text: string;
  usage: GeminiUsage | null;
  blocked: GeminiBlock;
  parts: Array<Record<string, unknown>>;
  calls: GeminiFunctionCall[];
} {
  let text = '';
  let blocked: GeminiBlock = chunk.promptFeedback?.blockReason ?? null;
  const candidate = chunk.candidates?.[0];
  const parts = (candidate?.content?.parts ?? []) as Array<
    Record<string, unknown>
  >;
  const calls: GeminiFunctionCall[] = [];
  for (const part of candidate?.content?.parts ?? []) {
    if (part.thought !== true && typeof part.text === 'string')
      text += part.text;
    const fn = part.functionCall;
    if (fn && typeof fn.name === 'string')
      calls.push({
        name: fn.name,
        args:
          fn.args && typeof fn.args === 'object' && !Array.isArray(fn.args)
            ? (fn.args as Record<string, unknown>)
            : {},
        ...(typeof fn.id === 'string' ? { id: fn.id } : {}),
      });
  }
  if (candidate?.finishReason && BLOCKED_FINISH.has(candidate.finishReason))
    blocked = candidate.finishReason;
  const meta = chunk.usageMetadata;
  return {
    text,
    blocked,
    parts,
    calls,
    usage: meta
      ? {
          inputTokens: meta.promptTokenCount ?? 0,
          outputTokens:
            (meta.candidatesTokenCount ?? 0) + (meta.thoughtsTokenCount ?? 0),
        }
      : null,
  };
}

/** Splits a server-sent event stream into each event's data, however the bytes were cut. Lines other than `data:` (comments, event names) are skipped; an event's data lines are joined. */
export async function* sseData(
  body: AsyncIterable<Uint8Array>,
): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = '';
  let data: string[] = [];
  const line = function* (raw: string) {
    const text = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (text === '') {
      if (data.length) yield data.join('\n');
      data = [];
    } else if (text.startsWith('data:'))
      data.push(text.slice(5).replace(/^ /, ''));
  };
  for await (const bytes of body) {
    buffer += decoder.decode(bytes, { stream: true });
    let at: number;
    while ((at = buffer.indexOf('\n')) >= 0) {
      yield* line(buffer.slice(0, at));
      buffer = buffer.slice(at + 1);
    }
  }
  buffer += decoder.decode();
  if (buffer) yield* line(buffer);
  if (data.length) yield data.join('\n');
}

/** A refused response as a GeminiError, from Google's error body ({ error: { code, message, status, details: [{ reason }] } }). The body is read only for its reason and message; the key is never in it, and neither reaches a person. */
export async function geminiError(response: Response): Promise<GeminiError> {
  let message = '';
  let reason: string | null = null;
  let status = response.status;
  try {
    const body = (await response.json()) as {
      error?: {
        message?: string;
        status?: string;
        details?: Array<{ reason?: string }>;
      };
    };
    message = String(body?.error?.message ?? '');
    reason =
      body?.error?.details?.find((d) => typeof d?.reason === 'string')
        ?.reason ??
      body?.error?.status ??
      null;
  } catch {
    await response.body?.cancel().catch(() => undefined);
  }
  // An unknown or expired key is a 400 at Google and a 401 everywhere else.
  if (
    status === 400 &&
    (reason === 'API_KEY_INVALID' || /api key not valid/i.test(message))
  )
    status = 401;
  return new GeminiError(status, { message, reason });
}

/** Statuses worth one more try before anything was streamed, as the SDKs' one retry does. */
const RETRY = new Set([408, 429, 500, 502, 503, 504]);

/**
 * One streamed answer from Gemini: `onText` gets each piece of text as it arrives. Resolves with what it used and whether it was blocked; rejects with a GeminiError when Google refuses the request, or with the fetch's own error when the connection fails. `idleMs` gives up on a stream that sends nothing for that long, with a TimeoutError.
 */
export async function streamGemini(
  call: GeminiCall,
  onText: (delta: string) => void,
  options: {
    signal: AbortSignal;
    idleMs: number;
    fetch?: typeof fetch;
    /** Retries before the first byte; one by default, as the SDKs do. */
    retries?: number;
  },
): Promise<{
  usage: GeminiUsage;
  blocked: GeminiBlock;
  parts: Array<Record<string, unknown>>;
  calls: GeminiFunctionCall[];
}> {
  const doFetch = options.fetch ?? fetch;
  const request = geminiRequest(call);
  const idle = new AbortController();
  let timer: NodeJS.Timeout | null = null;
  const touch = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(
      () =>
        idle.abort(
          Object.assign(new Error('Gemini sent nothing in time.'), {
            name: 'TimeoutError',
          }),
        ),
      options.idleMs,
    );
    timer.unref?.();
  };
  const signal = AbortSignal.any([options.signal, idle.signal]);
  try {
    let response: Response | null = null;
    for (let attempt = 0; ; attempt++) {
      touch();
      try {
        response = await doFetch(request.url, {
          method: 'POST',
          headers: request.headers,
          body: JSON.stringify(request.body),
          signal,
          redirect: 'manual',
        });
      } catch (err) {
        if (idle.signal.aborted) throw idle.signal.reason;
        if (options.signal.aborted || attempt >= (options.retries ?? 1))
          throw err;
        continue;
      }
      if (response.ok) break;
      if (RETRY.has(response.status) && attempt < (options.retries ?? 1)) {
        await response.body?.cancel().catch(() => undefined);
        continue;
      }
      throw await geminiError(response);
    }
    if (!response.body)
      return {
        usage: { inputTokens: 0, outputTokens: 0 },
        blocked: null,
        parts: [],
        calls: [],
      };
    let usage: GeminiUsage = { inputTokens: 0, outputTokens: 0 };
    let blocked: GeminiBlock = null;
    const parts: Array<Record<string, unknown>> = [];
    const calls: GeminiFunctionCall[] = [];
    // The body is read through its own reader, cancelled when the request is stopped or goes quiet, so a stalled stream ends however the body was made.
    const reader = response.body.getReader();
    const cancel = () => void reader.cancel().catch(() => undefined);
    signal.addEventListener('abort', cancel, { once: true });
    async function* bytes() {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        yield value;
      }
    }
    try {
      for await (const data of sseData(bytes())) {
        touch();
        let chunk: StreamChunk;
        try {
          chunk = JSON.parse(data) as StreamChunk;
        } catch {
          continue;
        }
        const read = readChunk(chunk);
        if (read.text) onText(read.text);
        if (read.usage) usage = read.usage;
        if (read.blocked) blocked = read.blocked;
        parts.push(...read.parts);
        calls.push(...read.calls);
      }
    } catch (err) {
      if (idle.signal.aborted) throw idle.signal.reason;
      throw err;
    } finally {
      signal.removeEventListener('abort', cancel);
    }
    if (idle.signal.aborted) throw idle.signal.reason;
    return { usage, blocked, parts, calls };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
