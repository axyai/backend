/**
 * A small client for one MCP server over Streamable HTTP (the MCP specification's transport): JSON-RPC posted to one URL, answered as JSON or as a stream of server-sent events, with the session id the server hands out on `initialize` sent back on every later request. Enough for what the chat needs from a server: its tools, and calling one. sheaf's search server (sheaf/src/mcp_server.py) is the first; Thry's will connect the same way.
 */

export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpCallResult {
  /** The tool's answer as text for the model: its structured content as JSON when it has one, else its text parts joined. */
  text: string;
  /** The structured answer, when the tool gave one. */
  structured: unknown;
  /** The tool said it failed (a bad argument, a known failure); its text says why. */
  isError: boolean;
}

export class McpError extends Error {
  constructor(
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
  }
}

const PROTOCOL_VERSION = '2025-06-18';

export class McpHttpClient {
  /** What the server tells a model about its tools, from its answer to `initialize`; null until then, or when it says nothing. */
  serverInstructions: string | null = null;
  private session: string | null = null;
  private initialized: Promise<void> | null = null;
  private nextId = 1;

  constructor(
    private readonly url: string,
    private readonly token: string | null,
    private readonly fetcher: typeof fetch = (
      input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) => fetch(input, init),
    private readonly timeoutMs = 30_000,
  ) {}

  async listTools(signal?: AbortSignal): Promise<McpTool[]> {
    await this.ready(signal);
    const tools: McpTool[] = [];
    let cursor: string | undefined;
    // A server may page its tools; ten pages is far more than any server here has.
    for (let page = 0; page < 10; page++) {
      const result = (await this.request(
        'tools/list',
        cursor ? { cursor } : {},
        signal,
      )) as {
        tools?: Array<{
          name: string;
          description?: string;
          inputSchema?: Record<string, unknown>;
        }>;
        nextCursor?: string;
      };
      for (const tool of result.tools ?? [])
        tools.push({
          name: tool.name,
          description: tool.description ?? '',
          inputSchema: tool.inputSchema ?? { type: 'object', properties: {} },
        });
      if (!result.nextCursor) break;
      cursor = result.nextCursor;
    }
    return tools;
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<McpCallResult> {
    await this.ready(signal);
    const result = (await this.request(
      'tools/call',
      { name, arguments: args },
      signal,
    )) as {
      content?: Array<{ type: string; text?: string }>;
      structuredContent?: unknown;
      isError?: boolean;
    };
    const text =
      result.structuredContent !== undefined
        ? JSON.stringify(result.structuredContent)
        : (result.content ?? [])
            .filter((part) => part.type === 'text' && part.text)
            .map((part) => part.text)
            .join('\n');
    return {
      text,
      structured: result.structuredContent,
      isError: Boolean(result.isError),
    };
  }

  /** `initialize` once per client, then the `initialized` notification; a stateless server answers both and issues no session. */
  private ready(signal?: AbortSignal): Promise<void> {
    this.initialized ??= (async () => {
      const init = (await this.request(
        'initialize',
        {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'axya', version: '1.0.0' },
        },
        signal,
      )) as { instructions?: unknown } | undefined;
      if (typeof init?.instructions === 'string' && init.instructions.trim())
        this.serverInstructions = init.instructions.trim();
      await this.post(
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        signal,
      );
    })().catch((err) => {
      this.initialized = null;
      throw err;
    });
    return this.initialized;
  }

  private async request(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const id = this.nextId++;
    const response = await this.post(
      { jsonrpc: '2.0', id, method, params },
      signal,
    );
    const messages = await readMessages(response);
    const answer = messages.find(
      (message) => (message as { id?: unknown }).id === id,
    ) as
      | { result?: unknown; error?: { message?: string; code?: number } }
      | undefined;
    if (!answer)
      throw new McpError(`The tool server sent no answer to ${method}.`);
    if (answer.error)
      throw new McpError(
        answer.error.message ?? `The tool server refused ${method}.`,
      );
    return answer.result;
  }

  private async post(
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': PROTOCOL_VERSION,
    };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    if (this.session) headers['Mcp-Session-Id'] = this.session;
    const timeout = AbortSignal.timeout(this.timeoutMs);
    let response: Response;
    try {
      response = await this.fetcher(this.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      throw new McpError(
        timeout.aborted
          ? 'The tool server did not answer in time.'
          : 'The tool server could not be reached.',
      );
    }
    const session = response.headers.get('mcp-session-id');
    if (session) this.session = session;
    if (response.status === 401 || response.status === 403)
      throw new McpError(
        'The tool server refused Axya’s token.',
        response.status,
      );
    // A session the server has forgotten: start again on the next call.
    if (response.status === 404 && this.session) {
      this.session = null;
      this.initialized = null;
    }
    if (!response.ok && response.status !== 202)
      throw new McpError(
        `The tool server answered ${response.status}.`,
        response.status,
      );
    return response;
  }
}

/** The JSON-RPC messages in an answer: one JSON body, or the `data:` lines of a stream of events. */
async function readMessages(response: Response): Promise<unknown[]> {
  if (response.status === 202) return [];
  const type = response.headers.get('content-type') ?? '';
  const body = await response.text();
  if (type.includes('text/event-stream')) {
    const messages: unknown[] = [];
    for (const event of body.split(/\r?\n\r?\n/)) {
      const data = event
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n');
      if (data) messages.push(JSON.parse(data));
    }
    return messages;
  }
  if (!body.trim()) return [];
  const parsed = JSON.parse(body) as unknown;
  return Array.isArray(parsed) ? (parsed as unknown[]) : [parsed];
}
