import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BadRequestException, Logger, NotFoundException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { PublicFetchError } from '../../common/access/public-https-fetch';
import { pipeErrors } from '../../common/access/fake-prisma.testing-spec';
import { LookupPaperDto, SearchPapersDto } from './dto/search-papers.dto';
import type { PaperSourceId } from './paper.types';
import { PapersService } from './papers.service';
import { SourceError, toSourceError, type SourceFetcher } from './source-http';

const fixture = (name: string) =>
  readFileSync(join(__dirname, 'fixtures', name), 'utf8');
const config = { get: () => undefined } as unknown as ConfigService;

// The service warns for every index it leaves out; the tests cause that on purpose.
beforeAll(() => {
  Logger.overrideLogger(false);
});

const HANG = Symbol('hang');
type Answer = string | Error | typeof HANG;

function sourceOf(url: string): Exclude<PaperSourceId, 'preprints'> {
  const host = new URL(url).hostname;
  if (host === 'api.openalex.org') return 'openalex';
  if (host === 'api.crossref.org') return 'crossref';
  if (host === 'export.arxiv.org') return 'arxiv';
  if (host === 'api.semanticscholar.org') return 'semantic_scholar';
  return 'pubmed';
}

/** A fake network: each index answers with a recorded sample, an error, or never. Every request is counted, so a test can tell whether the cache answered. */
function network(
  answers: Partial<
    Record<PaperSourceId, Answer | ((url: string) => Answer)>
  > = {},
) {
  // Preprints is Sheaf's, asked over MCP rather than this network, and absent without SHEAF_MCP_URL.
  const defaults: Record<
    Exclude<PaperSourceId, 'preprints'>,
    (url: string) => Answer
  > = {
    openalex: () => fixture('openalex-search.json'),
    crossref: () => fixture('crossref-search.json'),
    arxiv: () => fixture('arxiv-search.xml'),
    semantic_scholar: () =>
      JSON.stringify({
        total: 1,
        offset: 0,
        data: [JSON.parse(fixture('semantic-scholar-paper.json'))],
      }),
    pubmed: (url) =>
      url.includes('esearch')
        ? fixture('pubmed-esearch.json')
        : fixture('pubmed-esummary.json'),
  };
  const calls: string[] = [];
  const fetcher: SourceFetcher = (url) => {
    calls.push(url);
    const id = sourceOf(url);
    const given = answers[id];
    const answer =
      given === undefined
        ? defaults[id](url)
        : typeof given === 'function'
          ? given(url)
          : given;
    if (answer === HANG) return new Promise(() => undefined);
    if (answer instanceof Error) return Promise.reject(answer);
    return Promise.resolve({ status: 200, body: answer });
  };
  return { calls, fetcher };
}

const search = (overrides: Partial<SearchPapersDto> = {}): SearchPapersDto => ({
  q: 'eigenvalue gaps Wigner matrices',
  ...overrides,
});

describe('paper search', () => {
  it('asks every index and merges the same paper into one result', async () => {
    const { fetcher } = network();
    const response = await new PapersService(config, fetcher).search(search());
    expect(
      response.sources.map((source) => [source.id, source.status]),
    ).toEqual([
      ['openalex', 'ok'],
      ['crossref', 'ok'],
      ['arxiv', 'ok'],
      ['semantic_scholar', 'ok'],
      ['pubmed', 'ok'],
    ]);
    const bourgade = response.results.find(
      (paper) => paper.arxiv_id === '1812.10376',
    )!;
    expect(bourgade).toMatchObject({
      id: 'doi:10.4171/jems/1141',
      title: 'Extreme gaps between eigenvalues of Wigner matrices',
      authors: ['Paul Bourgade'],
      year: 2021,
      sources: ['openalex', 'arxiv', 'semantic_scholar'],
      citation_count: 77,
    });
    // Agreement of three indexes puts it first.
    expect(response.results[0].id).toBe('doi:10.4171/jems/1141');
    // Each paper appears once.
    expect(new Set(response.results.map((paper) => paper.id)).size).toBe(
      response.results.length,
    );
    expect(response).toMatchObject({
      page: 1,
      per_page: 10,
      sort: 'relevance',
      cached: false,
    });
  });

  it('leaves out an index that fails, is rate limited, or is slow, says so in words, and still answers', async () => {
    const { fetcher } = network({
      crossref: toSourceError(
        new PublicFetchError('The server answered with status 503.', 503),
      ),
      semantic_scholar: toSourceError(
        new PublicFetchError('The server answered with status 429.', 429),
      ),
      pubmed: new SourceError('timeout', 'The download took too long.'),
    });
    const response = await new PapersService(config, fetcher).search(search());
    expect(response.sources.filter((source) => source.status !== 'ok')).toEqual(
      [
        {
          id: 'crossref',
          name: 'Crossref',
          status: 'failed',
          message: 'Crossref could not be reached.',
          returned: 0,
          total: null,
        },
        {
          id: 'semantic_scholar',
          name: 'Semantic Scholar',
          status: 'rate_limited',
          message: 'Semantic Scholar is limiting requests right now.',
          returned: 0,
          total: null,
        },
        {
          id: 'pubmed',
          name: 'PubMed',
          status: 'timeout',
          message: 'PubMed took too long to answer.',
          returned: 0,
          total: null,
        },
      ],
    );
    expect(response.results.length).toBeGreaterThan(0);
    expect(
      response.results.every((paper) => !paper.sources.includes('crossref')),
    ).toBe(true);
  });

  it('gives up on an index that never answers, at its own deadline', async () => {
    const { fetcher } = network({ openalex: HANG });
    const service = new PapersService(config, fetcher);
    const openalex = (service as unknown as { sources: Record<string, object> })
      .sources.openalex;
    Object.defineProperty(openalex, 'timeoutMs', { value: 50 });
    const started = Date.now();
    const response = await service.search(
      search({ source: ['openalex', 'arxiv'] }),
    );
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(response.sources.map((source) => source.status)).toEqual([
      'timeout',
      'ok',
    ]);
    expect(response.results.length).toBeGreaterThan(0);
  });

  it('reuses an identical search for a few minutes, and shares one that is already running', async () => {
    const { calls, fetcher } = network();
    const service = new PapersService(config, fetcher);
    const [first, twin] = await Promise.all([
      service.search(search()),
      service.search(search({ q: '  Eigenvalue gaps   Wigner matrices ' })),
    ]);
    const asked = calls.length;
    // One request to each of the other four indexes, and three to PubMed (search, summaries, abstracts).
    expect(asked).toBe(7);
    expect(twin.results).toEqual(first.results);
    const again = await service.search(search());
    expect(calls.length).toBe(asked);
    expect(again.cached).toBe(true);
    await service.search(search({ sort: 'recent', source: ['openalex'] }));
    expect(calls.length).toBe(asked + 1);
  });

  it('does not keep an answer in which no index answered, so Try again asks again', async () => {
    const down = toSourceError(
      new PublicFetchError('The host could not be found.'),
    );
    const { calls, fetcher } = network({ openalex: down, pubmed: down });
    const service = new PapersService(config, fetcher);
    const response = await service.search(
      search({ source: ['openalex', 'pubmed'] }),
    );
    expect(response.results).toEqual([]);
    expect(response.sources.every((source) => source.status === 'failed')).toBe(
      true,
    );
    await service.search(search({ source: ['openalex', 'pubmed'] }));
    expect(calls.length).toBe(4);
  });

  it('applies year and open-access filters to indexes that cannot filter themselves', async () => {
    const { fetcher } = network();
    const response = await new PapersService(config, fetcher).search(
      search({
        year_from: 2020,
        open_access: true,
        source: ['crossref', 'pubmed'],
      }),
    );
    // Crossref and PubMed take the year but not the open-access filter here, so the merged list is filtered after: nothing older or closed may pass.
    expect(
      response.results.every(
        (paper) =>
          paper.open_access.is_open &&
          (paper.year === null || paper.year >= 2020),
      ),
    ).toBe(true);
  });

  it('says there are more results when an index reports more than this page', async () => {
    const { fetcher } = network();
    const response = await new PapersService(config, fetcher).search(
      search({ per_page: 3, source: ['openalex'] }),
    );
    expect(response.has_more).toBe(true);
  });
});

describe('looking up one paper', () => {
  const openAlexWork = () =>
    JSON.stringify(
      (JSON.parse(fixture('openalex-search.json')) as { results: unknown[] })
        .results[0],
    );

  it('resolves a DOI address to the merged paper', async () => {
    const { calls, fetcher } = network({
      openalex: openAlexWork(),
      crossref: toSourceError(
        new PublicFetchError('The server answered with status 404.', 404),
      ),
      semantic_scholar: fixture('semantic-scholar-paper.json'),
      pubmed: JSON.stringify({ esearchresult: { count: '0', idlist: [] } }),
    });
    const response = await new PapersService(config, fetcher).lookup(
      'https://doi.org/10.4171/JEMS/1141',
    );
    expect(response.identifier).toBe('doi:10.4171/jems/1141');
    expect(response.paper).toMatchObject({
      id: 'doi:10.4171/jems/1141',
      arxiv_id: '1812.10376',
      sources: ['openalex', 'semantic_scholar'],
    });
    expect(response.sources.every((source) => source.status === 'ok')).toBe(
      true,
    );
    expect(
      calls.some((url) =>
        url.startsWith('https://api.openalex.org/works/doi:10.4171/jems/1141?'),
      ),
    ).toBe(true);
    expect(
      calls.some((url) =>
        url.startsWith(
          'https://api.semanticscholar.org/graph/v1/paper/DOI:10.4171/jems/1141?',
        ),
      ),
    ).toBe(true);
    expect(calls.some((url) => url.includes('export.arxiv.org'))).toBe(false);
  });

  it('resolves an arXiv id through arXiv itself', async () => {
    const feed = fixture('arxiv-search.xml').replace(
      /<entry>[\s\S]*<\/entry>/,
      (all) => all.split('</entry>')[0] + '</entry>',
    );
    const { fetcher } = network({
      openalex: toSourceError(
        new PublicFetchError('The server answered with status 404.', 404),
      ),
      arxiv: feed,
      semantic_scholar: toSourceError(
        new PublicFetchError('The server answered with status 429.', 429),
      ),
    });
    const response = await new PapersService(config, fetcher).lookup(
      'arXiv:1812.10376v3',
    );
    expect(response.paper).toMatchObject({
      id: 'arxiv:1812.10376',
      title: 'Extreme gaps between eigenvalues of Wigner matrices',
      sources: ['arxiv'],
    });
    expect(
      response.sources.find((source) => source.id === 'semantic_scholar')
        ?.status,
    ).toBe('rate_limited');
  });

  it('answers 404 in words when no index has the paper, and 400 for something that is not an identifier', async () => {
    const missing = toSourceError(
      new PublicFetchError('The server answered with status 404.', 404),
    );
    const { fetcher } = network({
      openalex: missing,
      crossref: missing,
      semantic_scholar: missing,
      pubmed: JSON.stringify({ esearchresult: { idlist: [] } }),
    });
    const service = new PapersService(config, fetcher);
    await expect(service.lookup('10.1000/nothing-here')).rejects.toThrow(
      new NotFoundException(
        'No paper was found for the DOI 10.1000/nothing-here. Check it and try again.',
      ),
    );
    await expect(service.lookup('Hawking radiation')).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });
});

describe('what the routes accept', () => {
  it('refuses bad searches with sentences', async () => {
    expect(await pipeErrors(SearchPapersDto, { q: '   ' }, 'query')).toEqual([
      'Type something to search for.',
    ]);
    expect(
      await pipeErrors(SearchPapersDto, { q: 'x'.repeat(301) }, 'query'),
    ).toEqual(['Keep the search under 300 characters.']);
    expect(
      await pipeErrors(
        SearchPapersDto,
        { q: 'gaps', page: '0', per_page: '200' },
        'query',
      ),
    ).toEqual([
      'The page must be 1 or more.',
      'Ask for at most 25 results per page.',
    ]);
    expect(
      await pipeErrors(
        SearchPapersDto,
        { q: 'gaps', year_from: '2020', year_to: '2010' },
        'query',
      ),
    ).toEqual(['The last year must not be before the first year.']);
    expect(
      await pipeErrors(
        SearchPapersDto,
        { q: 'gaps', year_from: 'soon' },
        'query',
      ),
    ).toContain('The first year must be a year, such as 1998.');
    expect(
      await pipeErrors(
        SearchPapersDto,
        { q: 'gaps', open_access: 'maybe' },
        'query',
      ),
    ).toEqual(['Open access must be true or false.']);
    expect(
      await pipeErrors(
        SearchPapersDto,
        { q: 'gaps', source: 'arxiv,scholar' },
        'query',
      ),
    ).toEqual([
      'Sources are openalex, crossref, arxiv, preprints, semantic_scholar, pubmed.',
    ]);
    expect(
      await pipeErrors(SearchPapersDto, { q: 'gaps', sort: 'random' }, 'query'),
    ).toEqual(['Sort by relevance, recent, or cited.']);
    expect(await pipeErrors(LookupPaperDto, { id: '' }, 'query')).toEqual([
      'Give a DOI, an arXiv id, or a PubMed id.',
    ]);
  });

  it('reads flags and source lists from the address', async () => {
    const { pipeBody } =
      await import('../../common/access/fake-prisma.testing-spec');
    const dto = await pipeBody(
      SearchPapersDto,
      {
        q: ' gaps ',
        open_access: '1',
        source: 'ArXiv, pubmed,arxiv',
        page: '2',
      },
      'query',
    );
    expect(dto).toMatchObject({
      q: 'gaps',
      open_access: true,
      source: ['arxiv', 'pubmed'],
      page: 2,
    });
  });
});
