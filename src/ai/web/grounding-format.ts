/**
 * The words and shapes of a grounded answer, pure (no Nest, no Prisma), so the server, its tests, and the page's test read the same rules. A grounded answer searched the scholarly indexes, the web, or both before it answered; what it read is offered to the model beside the chat's own PDF passages, labelled after them ([Source n] keeps counting), wrapped as untrusted data (untrusted.ts). The PDF passages a reply cites keep their rows in message_sources; the web pages and index papers it cites have no column there, so they are stored inside the reply's content, after the answer, in one fenced `grounding` block (one line of JSON) that the page reads back after a reload. The block is written and checked only here, and kept small: at most MAX_STORED sources, each snippet at most SNIPPET_CHARS, the whole block under MAX_BLOCK_CHARS.
 */
import { UNTRUSTED_RULES, untrustedBlock } from './untrusted';
import { blockJson, inertBlocks, withoutBlocks } from '../stored-block';

export const SEARCH_MODES = ['papers', 'web', 'both'] as const;
export type SearchMode = (typeof SEARCH_MODES)[number];

export const GROUNDING_FENCE = 'grounding';
export const MAX_STORED = 24;
export const SNIPPET_CHARS = 400;
export const MAX_BLOCK_CHARS = 40_000;
/** How many web pages and index papers one ordinary answer reads, and how much of each the model is given. */
export const WEB_READS = 3;
export const PAPER_READS = 3;
export const PASSAGE_CHARS = 1_600;

export type FoundKind = 'web' | 'paper';
/** How the passage was read: the page itself, a PDF, an index's abstract, or (when the page could not be read) the search provider's own snippet. */
export type FoundRead = 'page' | 'pdf' | 'abstract' | 'snippet';

export interface FoundPaper {
  /** The paper search's id ("doi:…", "arxiv:…"). */
  id: string;
  doi: string | null;
  arxiv_id: string | null;
  authors: string[];
  year: number | null;
  venue: string | null;
  /** A free PDF when an index knows one, so the page can offer Add to chat. */
  pdf_url: string | null;
  is_open: boolean;
}

/** A web page or an index paper offered to the model. `text` is what the model reads and is never stored; `snippet` is what is kept with the answer. */
export interface FoundSource {
  label: string;
  kind: FoundKind;
  title: string;
  url: string;
  site: string;
  date: string | null;
  text: string;
  snippet: string;
  flagged: string | null;
  read: FoundRead;
  paper: FoundPaper | null;
}

export type StoredFound = Omit<FoundSource, 'text'>;

/** A found source as it is kept: everything but the text the model read. */
export function storedFound(source: FoundSource): StoredFound {
  return {
    label: source.label,
    kind: source.kind,
    title: source.title,
    url: source.url,
    site: source.site,
    date: source.date,
    snippet: source.snippet,
    flagged: source.flagged,
    read: source.read,
    paper: source.paper,
  };
}

export interface GroundingRecord {
  v: 1;
  mode: SearchMode;
  /** The searches made, as sent. */
  queries: { papers: string | null; web: string | null };
  /** Which web search answered (brave, tavily, exa, local), null when the web was not searched. */
  provider: string | null;
  /** The answers came from the development source, not the real web. */
  development: boolean;
  /** The sources the reply cited, in the order it cited them. */
  sources: StoredFound[];
  /** How many web pages and papers were offered in all. */
  offered: number;
  /** What did not go to plan, in sentences ("The web search failed, so…"). */
  notices: string[];
}

/** The rules for citing what was found, added to the system text when anything was. */
export const FOUND_INSTRUCTIONS = `Before answering, Axya searched for this question and read what it found. Each passage is labelled [Source n], continuing after any passages from the chat's own papers.
1. Answer from these passages where they bear on the question. You may add general knowledge, but say when you do.
2. Cite with exactly [Source n] right after the sentence it supports. For two sources write [Source 1] [Source 3]. Cite only sources you used, and never invent a label.
3. Prefer the chat's own papers when they answer the question; use the web and the indexes to add to them or to check them.
4. Do not add a list of references at the end; the sources are shown beside your answer.
5. Write mathematics in LaTeX ($...$ inline, $$...$$ on its own line).

${UNTRUSTED_RULES}`;

const KIND_WORDS: Record<FoundKind, string> = {
  web: 'web page',
  paper: 'paper from a scholarly index',
};

/** What was found, as the text that goes before the person's question. */
export function foundUserText(found: readonly FoundSource[]): string {
  const blocks = found.map((source) =>
    untrustedBlock({
      label: source.label,
      kind: KIND_WORDS[source.kind],
      title: source.title,
      site: source.site,
      address: source.url,
      date: source.date,
      flagged: source.flagged,
      text: source.text,
    }),
  );
  return `Passages found by searching${found.some((s) => s.kind === 'web') ? ' the web' : ''}${found.some((s) => s.kind === 'paper') ? `${found.some((s) => s.kind === 'web') ? ' and' : ''} the scholarly indexes` : ''}:\n\n${blocks.join('\n\n')}`;
}

/** Labels the found sources after `after` passages from the chat's papers. */
export function labelFound<T extends { label: string }>(
  found: readonly T[],
  after: number,
): T[] {
  return found.map((source, index) => ({
    ...source,
    label: `Source ${after + index + 1}`,
  }));
}

const flat = (text: string, max: number) => {
  const value = text.replace(/\s+/g, ' ').trim();
  if (value.length <= max) return value;
  const cut = value.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
};

/** A snippet to keep: the start of the passage read, cut at a word. */
export const snippetFor = (text: string) => flat(text, SNIPPET_CHARS);

/** One found source on the wire (the `sources` event and the live copy of it), with the PDF fields every reader of that event already knows set to nothing. */
export function foundEntry(source: FoundSource | StoredFound) {
  return {
    label: source.label,
    kind: source.kind,
    title: source.title,
    url: source.url,
    site: source.site,
    date: source.date,
    snippet: source.snippet,
    flagged: source.flagged,
    read: source.read,
    paper: source.paper,
    file_name: source.title,
    page: null,
    pdf_id: null,
    start: null,
    end: null,
    score: null,
    highlight_id: null,
  };
}

const isString = (value: unknown): value is string => typeof value === 'string';
const stringOrNull = (value: unknown, max: number): string | null =>
  isString(value) ? value.slice(0, max) : null;

/** A stored source checked and clipped; null when it is not one. */
export function checkFound(value: unknown): StoredFound | null {
  if (!value || typeof value !== 'object') return null;
  const s = value as Record<string, unknown>;
  if (!isString(s.label) || !/^Source \d{1,3}$/.test(s.label)) return null;
  if (s.kind !== 'web' && s.kind !== 'paper') return null;
  if (!isString(s.title) || !isString(s.url) || !/^https:\/\//i.test(s.url))
    return null;
  const read: FoundRead =
    s.read === 'pdf' || s.read === 'abstract' || s.read === 'snippet'
      ? s.read
      : 'page';
  const p =
    s.paper && typeof s.paper === 'object'
      ? (s.paper as Record<string, unknown>)
      : null;
  return {
    label: s.label,
    kind: s.kind,
    title: s.title.slice(0, 300),
    url: s.url.slice(0, 2_000),
    site: isString(s.site) ? s.site.slice(0, 120) : '',
    date: stringOrNull(s.date, 10),
    snippet: isString(s.snippet) ? flat(s.snippet, SNIPPET_CHARS) : '',
    flagged: stringOrNull(s.flagged, 300),
    read,
    paper:
      p && isString(p.id)
        ? {
            id: p.id.slice(0, 200),
            doi: stringOrNull(p.doi, 200),
            arxiv_id: stringOrNull(p.arxiv_id, 40),
            authors: Array.isArray(p.authors)
              ? p.authors
                  .filter(isString)
                  .slice(0, 8)
                  .map((name) => name.slice(0, 120))
              : [],
            year:
              typeof p.year === 'number' && Number.isInteger(p.year)
                ? p.year
                : null,
            venue: stringOrNull(p.venue, 200),
            pdf_url:
              isString(p.pdf_url) && /^https:\/\//i.test(p.pdf_url)
                ? p.pdf_url.slice(0, 2_000)
                : null,
            is_open: p.is_open === true,
          }
        : null,
  };
}

/** A fenced block of one line of JSON, its backticks escaped so nothing inside can end the fence. */
export function fencedJson(fence: string, value: unknown): string {
  return `\`\`\`${fence}\n${JSON.stringify(value).replace(/`/g, '\\u0060')}\n\`\`\``;
}

/** The stored block for a grounded reply: the cited sources (at most MAX_STORED), shortened until the block is under MAX_BLOCK_CHARS. */
export function groundingBlock(record: GroundingRecord): string {
  let sources = record.sources
    .slice(0, MAX_STORED)
    .map((source) => checkFound(source))
    .filter((s): s is StoredFound => s !== null);
  let block = fencedJson(GROUNDING_FENCE, {
    ...record,
    sources,
    notices: record.notices.slice(0, 6).map((n) => n.slice(0, 300)),
  });
  while (block.length > MAX_BLOCK_CHARS && sources.length) {
    sources = sources.slice(0, -1);
    block = fencedJson(GROUNDING_FENCE, {
      ...record,
      sources,
      notices: record.notices.slice(0, 6),
    });
  }
  return block;
}

/** The record stored in a reply, checked; null for a reply without one or with one that cannot be read. */
export function readGrounding(content: string): GroundingRecord | null {
  const json = blockJson(content, GROUNDING_FENCE);
  if (json === null) return null;
  try {
    const raw = JSON.parse(json) as Record<string, unknown>;
    if (!raw || raw.v !== 1 || !Array.isArray(raw.sources)) return null;
    const mode = (SEARCH_MODES as readonly unknown[]).includes(raw.mode)
      ? (raw.mode as SearchMode)
      : 'both';
    const queries = (raw.queries ?? {}) as Record<string, unknown>;
    return {
      v: 1,
      mode,
      queries: {
        papers: stringOrNull(queries.papers, 300),
        web: stringOrNull(queries.web, 300),
      },
      provider: stringOrNull(raw.provider, 20),
      development: raw.development === true,
      sources: raw.sources
        .map(checkFound)
        .filter((s): s is StoredFound => s !== null)
        .slice(0, MAX_STORED),
      offered: typeof raw.offered === 'number' ? raw.offered : 0,
      notices: Array.isArray(raw.notices)
        ? raw.notices.filter(isString).slice(0, 6)
        : [],
    };
  } catch {
    return null;
  }
}

/** A stored reply: the answer, then its block. */
export function withGrounding(answer: string, record: GroundingRecord): string {
  const text = inertBlocks(answer).trim();
  return text ? `${text}\n\n${groundingBlock(record)}` : groundingBlock(record);
}

/** The cited found sources, in the order the answer first cites them; a label that names none is ignored. */
export function citedFound<T extends { label: string }>(
  text: string,
  found: readonly T[],
): T[] {
  const order: number[] = [];
  for (const group of text.matchAll(/\[(Source \d+(?:\s*,\s*Source \d+)*)\]/g))
    for (const label of group[1].matchAll(/Source (\d+)/g)) {
      const n = Number(label[1]);
      if (!order.includes(n)) order.push(n);
    }
  return order.flatMap((n) =>
    found.filter((source) => source.label === `Source ${n}`),
  );
}

/** A stored reply as a model reads it in a later question: the grounding, research, and tool-call blocks left out (the model read the tools' answers when it made them; a later question can call them again). */
export function storedForModel(content: string): string {
  if (
    !content.includes('```grounding\n') &&
    !content.includes('```research\n') &&
    !content.includes('```tools\n')
  )
    return content;
  return withoutBlocks(content, [GROUNDING_FENCE, 'research', 'tools']).trim();
}
