/**
 * The tools a chat's model may call: those of the MCP servers the operators configured (AXYA_MCP_SERVERS, and SHEAF_MCP_URL as a shorthand), each server's tools named `<server>_<tool>` so two servers never collide. Sheaf (arXiv's metadata: search, records, what is new) is the first; Thry's server (Aleph's graph) joins as one more entry when it is ready, with no code here changed. With no server configured there is no toolbox, and chats answer as they always have.
 *
 * Every answer a tool gives the model is cut to a bounded size, and every call is described in one line for the reader, as the chat shows it while it runs.
 */
import { Logger } from '@nestjs/common';
import { McpError, McpHttpClient, type McpTool } from './mcp-client';

export interface ChatTool {
  /** The name the model calls it by: `<server>_<tool>`. */
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  server: string;
  remoteName: string;
}

export interface ToolOutcome {
  ok: boolean;
  /** What the model reads back, bounded. */
  text: string;
  /** What the reader sees when it finishes, one line. */
  summary: string;
  /** The structured answer, for the reader's expanded view. */
  output: unknown;
}

interface Server {
  name: string;
  title: string;
  client: McpHttpClient;
  /** Null: the server's own, from `initialize`. */
  instructions: string | null;
}

interface ServerConfig {
  name: string;
  title: string;
  url: string;
  token?: string | null;
  instructions?: string | null;
}

const SERVER_NAME = /^[a-z][a-z0-9]{0,15}$/;

/** One entry of AXYA_MCP_SERVERS, or what is wrong with it. */
function serverConfig(raw: unknown): ServerConfig | string {
  const entry = (raw ?? {}) as Record<string, unknown>;
  const name = typeof entry.name === 'string' ? entry.name.trim() : '';
  if (!SERVER_NAME.test(name))
    return `"${name}" is not a server name (lowercase letters and digits, from a letter, at most 16).`;
  const url = typeof entry.url === 'string' ? entry.url.trim() : '';
  if (!/^https?:\/\/\S+$/i.test(url))
    return `the server "${name}" has no http or https url.`;
  const text = (key: string) =>
    typeof entry[key] === 'string' && entry[key].trim()
      ? entry[key].trim()
      : null;
  return {
    name,
    title: text('title') ?? name,
    url,
    token: text('token'),
    instructions: text('instructions'),
  };
}

const SHEAF_INSTRUCTIONS =
  'You can search the preprints of every server (arXiv, bioRxiv, medRxiv, SSRN, Research Square, the OSF servers, ChemRxiv, HAL, Zenodo, and more) through the Sheaf tools: sheaf_search_papers finds papers on a subject (hybrid mode by default), narrowed by servers, fields, an author, or dates; sheaf_get_paper reads one paper’s full record by any id, DOI, or link; sheaf_get_papers reads several; sheaf_list_servers says which servers are held; and sheaf_browse lists what is new on a server or in a field. Use them when a question is about the research literature. Cite each paper you use as a link to its page (each hit has one), say which server it is on, and say that a preprint has not been peer reviewed unless it has a published version. The tools hold metadata (titles, abstracts, authors, dates), not the papers’ full text; say so when that matters.';

/** A tool answer longer than this is cut, with a note saying so, so one call can never fill a model's window. */
export const MAX_TOOL_TEXT = 16_000;
const LIST_TTL_MS = 10 * 60_000;
const RETRY_AFTER_FAILURE_MS = 60_000;
const NAME = /^[a-zA-Z0-9_-]{1,64}$/;

export class ChatToolbox {
  private readonly logger = new Logger(ChatToolbox.name);
  private cache: { at: number; tools: ChatTool[] } | null = null;
  private failedAt = 0;

  constructor(private readonly servers: Server[]) {}

  /** The toolbox the environment configures, or null when no server is set. */
  /**
   * The toolbox the environment configures, or null when no server is set. AXYA_MCP_SERVERS is a JSON list of servers, each `{ "name", "title", "url", "token"?, "instructions"? }`: `name` (lowercase letters and digits) prefixes its tools, `title` names it to the reader, and `instructions` tells the model when to use it (the server's own, from `initialize`, when left out). SHEAF_MCP_URL and SHEAF_MCP_TOKEN are a shorthand for sheaf. An entry that cannot be used is left out and logged; a name used twice keeps its first.
   */
  static fromEnv(
    get: (key: string) => string | undefined,
    fetcher?: typeof fetch,
  ): ChatToolbox | null {
    const logger = new Logger(ChatToolbox.name);
    const servers: Server[] = [];
    const add = (entry: ServerConfig) => {
      if (servers.some((server) => server.name === entry.name)) {
        logger.warn(
          `Tool server "${entry.name}" is configured twice; the first is used.`,
        );
        return;
      }
      servers.push({
        name: entry.name,
        title: entry.title,
        client: new McpHttpClient(entry.url, entry.token ?? null, fetcher),
        instructions: entry.instructions ?? null,
      });
    };
    const listed = get('AXYA_MCP_SERVERS')?.trim();
    if (listed) {
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(listed);
      } catch {
        logger.warn(
          'AXYA_MCP_SERVERS is not JSON; no servers were read from it.',
        );
      }
      for (const raw of Array.isArray(parsed) ? parsed : []) {
        const entry = serverConfig(raw);
        if (typeof entry === 'string')
          logger.warn(`AXYA_MCP_SERVERS: ${entry}`);
        else add(entry);
      }
    }
    const sheafAddress = get('SHEAF_MCP_URL')?.trim();
    if (sheafAddress)
      add({
        name: 'sheaf',
        title: 'Preprints',
        url: sheafAddress,
        token: get('SHEAF_MCP_TOKEN')?.trim() || null,
        instructions: SHEAF_INSTRUCTIONS,
      });
    return servers.length ? new ChatToolbox(servers) : null;
  }

  /** What the model is told about the tools, after the rest of its instructions. */
  get instructions(): string {
    return this.servers
      .map(
        (server) =>
          server.instructions ?? server.client.serverInstructions ?? '',
      )
      .filter(Boolean)
      .join('\n\n');
  }

  /** Every configured server's tools, kept for ten minutes; a server that cannot be reached is left out and asked again a minute later, so a chat never waits on a broken server. */
  async tools(signal?: AbortSignal): Promise<ChatTool[]> {
    if (this.cache && Date.now() - this.cache.at < LIST_TTL_MS)
      return this.cache.tools;
    if (Date.now() - this.failedAt < RETRY_AFTER_FAILURE_MS)
      return this.cache?.tools ?? [];
    const found: ChatTool[] = [];
    let failed = false;
    for (const server of this.servers) {
      try {
        const listed: McpTool[] = await server.client.listTools(signal);
        for (const tool of listed) {
          const name = `${server.name}_${tool.name}`;
          if (!NAME.test(name)) continue;
          found.push({
            name,
            description: tool.description,
            inputSchema: tool.inputSchema,
            server: server.name,
            remoteName: tool.name,
          });
        }
      } catch (err) {
        if (signal?.aborted) throw err;
        failed = true;
        this.logger.warn(
          `The ${server.name} tool server could not list its tools: ${(err as Error).message}`,
        );
      }
    }
    if (failed) this.failedAt = Date.now();
    if (!failed || found.length) this.cache = { at: Date.now(), tools: found };
    return found;
  }

  /** Runs one call. A failure is never thrown at the chat: it becomes the tool's answer, which the model reads and can work around. */
  async run(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ToolOutcome> {
    const tool = (await this.tools(signal)).find(
      (entry) => entry.name === name,
    );
    const server = tool && this.servers.find((s) => s.name === tool.server);
    if (!tool || !server) return failed(`There is no tool named ${name}.`);
    try {
      const result = await server.client.callTool(
        tool.remoteName,
        args,
        signal,
      );
      const text = bounded(result.text);
      if (result.isError) return { ...failed(firstLine(result.text)), text };
      return {
        ok: true,
        text,
        summary: summarizeResult(result.structured),
        output: result.structured ?? result.text,
      };
    } catch (err) {
      if (signal?.aborted) throw err;
      const message =
        err instanceof McpError
          ? err.message
          : 'The tool server sent an answer that could not be read.';
      return failed(message);
    }
  }

  /** Where a tool's answers come from, for the reader: "Preprints, through sheaf". */
  sourceOf(name: string): string {
    const server = this.servers.find((s) => name.startsWith(`${s.name}_`));
    return server ? `${server.title}, through ${server.name}` : 'A tool server';
  }

  /** A tool's name for the reader: "Search preprints", not sheaf_search_papers. */
  titleOf(name: string): string {
    const tool = name.replace(/^[a-z0-9]+_/, '');
    return TITLES[tool] ?? tool.replace(/_/g, ' ');
  }
}

const TITLES: Record<string, string> = {
  search_papers: 'Search preprints',
  get_paper: 'Read a paper’s record',
  get_papers: 'Read papers’ records',
  list_servers: 'List preprint servers',
  get_outline: 'Read a paper’s outline',
  get_references: 'Read a paper’s references',
  get_citations: 'Find citing papers',
  browse: 'Browse new preprints',
};

/** What a call is doing, in one line, from its arguments. */
export function describeCall(
  name: string,
  args: Record<string, unknown>,
): string {
  const tool = name.replace(/^[a-z0-9]+_/, '');
  const text = (key: string) => {
    const value = args[key];
    return typeof value === 'string' ? value : '';
  };
  const list = (key: string) =>
    Array.isArray(args[key])
      ? (args[key] as unknown[]).filter((v) => typeof v === 'string').join(', ')
      : '';
  if (tool === 'search_papers')
    return text('query')
      ? `“${clip(text('query'), 80)}”`
      : text('author')
        ? `By ${clip(text('author'), 60)}`
        : '';
  if (tool === 'browse')
    return `The newest in ${clip(text('category') || list('fields') || list('servers'), 60)}`;
  if (tool === 'get_papers')
    return Array.isArray(args.ids) ? `${args.ids.length} papers` : '';
  if (text('id')) return clip(text('id'), 80);
  if (text('arxiv_id')) return `arXiv ${text('arxiv_id')}`;
  return '';
}

function summarizeResult(structured: unknown): string {
  if (!structured || typeof structured !== 'object') return 'Done';
  const value = structured as Record<string, unknown>;
  const count = (list: unknown, one: string, many: string) =>
    Array.isArray(list)
      ? `${list.length} ${list.length === 1 ? one : many}`
      : null;
  if (value.available === false && typeof value.reason === 'string')
    return firstLine(value.reason);
  if (value.found === false) return 'No such paper';
  return (
    count(value.hits, 'paper', 'papers') ??
    count(value.papers, 'paper', 'papers') ??
    count(value.citations, 'citing paper', 'citing papers') ??
    count(value.references, 'reference', 'references') ??
    count(value.sections, 'heading', 'headings') ??
    (typeof value.title === 'string' ? clip(value.title, 90) : 'Done')
  );
}

function failed(message: string): ToolOutcome {
  return { ok: false, text: message, summary: message, output: null };
}

function bounded(text: string): string {
  return text.length <= MAX_TOOL_TEXT
    ? text
    : `${text.slice(0, MAX_TOOL_TEXT)}\n[The answer was cut at ${MAX_TOOL_TEXT.toLocaleString('en-US')} characters; ask for fewer results to see all of it.]`;
}

const firstLine = (text: string) => clip(text.split('\n')[0].trim(), 160);
const clip = (text: string, most: number) =>
  text.length > most ? `${text.slice(0, most - 1)}…` : text;
