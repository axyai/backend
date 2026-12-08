/**
 * Grounded answers in the ordinary chat: when the person turns Search on (Papers, Web, or both), the server searches before the model is asked, with a search made from the question's own words (passages.ts, no extra model call), reads the top few results (index papers by their abstracts, web pages through the page reader), screens each passage for text addressed to an AI (untrusted.ts), and hands them to the chat as sources labelled after the chat's own PDF passages. It installs itself on the chat service (AiChatService.ground), so the chat route needs no other change; without this module the chat answers as before.
 */
import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { AiChatService, type PreparedChat } from '../ai-chat.service';
import { PapersService } from '../../modules/papers/papers.service';
import type { Paper } from '../../modules/papers/paper.types';
import { WebSearchService } from './web-search.service';
import { OWN_KEY_WEB_SEARCHES_PER_DAY } from '../../common/plan-limits.service';
import { PageReader, corpusTransport } from './page-reader';
import { WebSearchError, type WebResult } from './web-search.types';
import { bestPassage, queryOf } from './passages';
import { screenText } from './untrusted';
import {
  PAPER_READS,
  PASSAGE_CHARS,
  WEB_READS,
  snippetFor,
  type FoundPaper,
  type FoundSource,
  type SearchMode,
} from './grounding-format';

/** The most time searching and reading may take before the answer starts with what arrived. */
const GROUNDING_BUDGET_MS = 20_000;

/** What a grounded question found, for its prompt and for the block stored with its answer. */
export interface Grounding {
  mode: SearchMode;
  queries: { papers: string | null; web: string | null };
  provider: string | null;
  development: boolean;
  found: FoundSource[];
  notices: string[];
}

/** The `search` events a grounded answer adds to the stream, before `sources`. */
export type SearchEvent =
  | {
      type: 'search';
      state: 'searching';
      mode: SearchMode;
      queries: { papers: string | null; web: string | null };
    }
  | {
      type: 'search';
      state: 'done';
      mode: SearchMode;
      found: number;
      notices: string[];
    };

/** The search the local test model's bracket words ask for: [web], [papers], or both. */
export function bracketMode(question: string): SearchMode | null {
  const web = /\[web\]|\[injected\]|\[web-fail\]/i.test(question);
  const papers = /\[papers\]/i.test(question);
  return web && papers ? 'both' : web ? 'web' : papers ? 'papers' : null;
}

const withTimeout = <T>(
  work: Promise<T>,
  ms: number,
  fallback: T,
): Promise<T> =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });

/** An abstract as the indexes send it, without the escaped line breaks and runs of space some of them carry. */
export function cleanAbstract(text: string | null | undefined): string {
  return (text ?? '').replace(/\\n/g, ' ').replace(/\s+/g, ' ').trim();
}

/** A paper's https address: its own when it is https, else its DOI's; null when it has neither. */
export function httpsAddress(
  url: string | null | undefined,
  doi: string | null | undefined,
): string | null {
  if (url && /^https:\/\//i.test(url)) return url;
  return doi ? `https://doi.org/${doi}` : null;
}

/** A paper from the indexes as a found source, read from its abstract. */
export function paperSource(paper: Paper, label = ''): FoundSource | null {
  const abstract = cleanAbstract(paper.abstract);
  const url =
    httpsAddress(paper.url, paper.doi) ??
    (paper.arxiv_id ? `https://arxiv.org/abs/${paper.arxiv_id}` : null);
  if (!url) return null;
  const byline = [
    paper.authors.slice(0, 4).join(', ') +
      (paper.authors.length > 4 ? ', and others' : ''),
    paper.venue,
    paper.year,
  ]
    .filter(Boolean)
    .join('. ');
  const text = `${paper.title}. ${byline}.${abstract ? `\n\nAbstract: ${abstract}` : '\n\n(The index has no abstract for this paper.)'}`;
  const screened = screenText(text);
  return {
    label,
    kind: 'paper',
    title: paper.title,
    url,
    site:
      paper.venue ??
      (paper.arxiv_id ? 'arXiv' : new URL(url).hostname.replace(/^www\./, '')),
    date: paper.year ? String(paper.year) : null,
    text: screened.text.slice(0, PASSAGE_CHARS * 2),
    snippet: snippetFor(abstract || paper.title),
    flagged: screened.flagged,
    read: 'abstract',
    paper: paperFields(paper),
  };
}

export function paperFields(paper: Paper): FoundPaper {
  return {
    id: paper.id,
    doi: paper.doi,
    arxiv_id: paper.arxiv_id,
    authors: paper.authors.slice(0, 8),
    year: paper.year,
    venue: paper.venue,
    pdf_url: paper.open_access.pdf_url,
    is_open: paper.open_access.is_open,
  };
}

@Injectable()
export class GroundingService implements OnModuleInit {
  private readonly logger = new Logger(GroundingService.name);

  constructor(
    private readonly chat: AiChatService,
    private readonly papers: PapersService,
    private readonly web: WebSearchService,
    private readonly reader: PageReader,
  ) {}

  onModuleInit() {
    this.chat.ground = (prepared, emit, signal) =>
      this.ground(prepared, emit, signal);
    this.chat.bracketSearch = bracketMode;
    // With the development source, its corpus addresses are answered from memory; every other address still goes through the guarded fetch.
    if (this.web.development)
      this.reader.transport = corpusTransport(this.reader.transport);
  }

  /** Searches and reads for one question. Never throws: what failed becomes a notice, and the answer goes ahead with what was found. */
  async ground(
    prepared: PreparedChat,
    emit: (event: SearchEvent) => void,
    signal: AbortSignal,
  ): Promise<Grounding | null> {
    const mode = prepared.search;
    if (!mode) return null;
    const question = prepared.question.content;
    const query =
      queryOf(question) ?? question.replace(/\s+/g, ' ').trim().slice(0, 200);
    const wantsPapers = mode === 'papers' || mode === 'both';
    const notices: string[] = [];
    // On the person's own model key nothing else counts the search, which runs on Axya's search key: a few a day (common/plan-limits.service.ts).
    const wantsWeb =
      (mode === 'web' || mode === 'both') &&
      (await this.mayUseWeb(prepared, notices));
    const queries = {
      papers: wantsPapers ? query : null,
      web: wantsWeb ? query : null,
    };
    emit({ type: 'search', state: 'searching', mode, queries });
    const [papers, pages] = await Promise.all([
      wantsPapers
        ? withTimeout(this.findPapers(query, notices), GROUNDING_BUDGET_MS, [])
        : Promise.resolve([]),
      wantsWeb
        ? withTimeout(
            this.findPages(query, question, notices, signal),
            GROUNDING_BUDGET_MS,
            [],
          )
        : Promise.resolve([]),
    ]);
    const found = [...papers, ...pages];
    const availability = this.web.availability();
    emit({ type: 'search', state: 'done', mode, found: found.length, notices });
    return {
      mode,
      queries,
      provider: wantsWeb ? availability.provider : null,
      development: wantsWeb && availability.development,
      found,
      notices,
    };
  }

  /** Whether this question's web search may run: always on Axya's model keys (the message is counted) and from the development source; on the person's own key, while today's own-key searches last. */
  private async mayUseWeb(
    prepared: PreparedChat,
    notices: string[],
  ): Promise<boolean> {
    if (prepared.route.source !== 'own' || this.web.development) return true;
    if (await this.chat.plans.takeOwnKeySearch(prepared.userId)) return true;
    notices.push(
      `You have used today’s ${OWN_KEY_WEB_SEARCHES_PER_DAY} web searches with your own model key, so the web was not searched. The answer uses what else was found.`,
    );
    return false;
  }

  /** The best few papers from the indexes, read from their abstracts. */
  async findPapers(query: string, notices: string[]): Promise<FoundSource[]> {
    try {
      const answer = await this.papers.search({
        q: query.slice(0, 300),
        page: 1,
        per_page: 8,
        sort: 'relevance',
      });
      const failed = answer.sources.filter((source) => source.status !== 'ok');
      if (failed.length === answer.sources.length && answer.sources.length)
        notices.push(
          'The scholarly indexes could not be reached, so no papers were searched.',
        );
      // Papers with an abstract first, in the order search ranked them.
      const ranked = [...answer.results].sort(
        (a, b) => Number(!!b.abstract) - Number(!!a.abstract),
      );
      return ranked
        .map((paper) => paperSource(paper))
        .filter((source): source is FoundSource => source !== null)
        .slice(0, PAPER_READS);
    } catch (error) {
      this.logger.warn(
        `Paper search for a grounded answer failed: ${(error as Error)?.message}`,
      );
      notices.push('The paper search failed, so no papers were searched.');
      return [];
    }
  }

  /** The top web results, each read for its best passage. A page that cannot be read falls back to the provider's snippet when its terms allow keeping it, else is left out. */
  async findPages(
    query: string,
    question: string,
    notices: string[],
    signal: AbortSignal,
  ): Promise<FoundSource[]> {
    let results: WebResult[];
    try {
      results = await this.web.search(query, { count: 6, question });
    } catch (error) {
      notices.push(
        error instanceof WebSearchError
          ? `${error.message} The answer uses what else was found.`
          : 'The web search failed. The answer uses what else was found.',
      );
      return [];
    }
    if (!results.length) {
      notices.push('The web search found nothing for this question.');
      return [];
    }
    const keepsSnippets = this.web.provider?.storesSnippets ?? false;
    const out: FoundSource[] = [];
    // Read one more than needed, in order, so a page that cannot be read leaves room for the next. A page its site's robots file keeps Axya out of is never quoted, not even from the search's snippet.
    const read = await Promise.all(
      results
        .slice(0, WEB_READS + 1)
        .map((result) =>
          signal.aborted
            ? Promise.resolve(null)
            : this.reader.read(result.url).then((page) => ({ result, page })),
        ),
    );
    let skipped = 0;
    for (const entry of read) {
      if (!entry || out.length >= WEB_READS) continue;
      const { result, page } = entry;
      if (page.ok) {
        const screened = screenText(
          bestPassage(page.text, query, PASSAGE_CHARS),
        );
        out.push({
          label: '',
          kind: 'web',
          title: page.title || result.title,
          url: result.url,
          site: page.site || result.site,
          date: page.date ?? result.date,
          text: screened.text,
          snippet: snippetFor(screened.text),
          flagged: screened.flagged,
          read: page.kind === 'pdf' ? 'pdf' : 'page',
          paper: null,
        });
      } else if (keepsSnippets && result.snippet && page.reason !== 'robots') {
        const screened = screenText(result.snippet);
        out.push({
          label: '',
          kind: 'web',
          title: result.title,
          url: result.url,
          site: result.site,
          date: result.date,
          text: screened.text,
          snippet: snippetFor(screened.text),
          flagged: screened.flagged,
          read: 'snippet',
          paper: null,
        });
      } else skipped += 1;
    }
    if (skipped)
      notices.push(
        `${skipped === 1 ? 'One page' : `${skipped} pages`} could not be read and ${skipped === 1 ? 'was' : 'were'} left out.`,
      );
    return out;
  }
}
