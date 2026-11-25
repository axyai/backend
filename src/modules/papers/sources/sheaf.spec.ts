import 'reflect-metadata';
import type { McpHttpClient } from '../../../ai/tools/mcp-client';
import { SourceError } from '../source-http';
import { SheafSource } from './sheaf';
import { emptyPapersConfig } from './source';

/* arXiv and the other preprint servers through Sheaf, with a fake MCP client in place of the server. */

const hit = (n: number) => ({
  id: `2101.0000${n}`,
  server: 'arxiv',
  server_name: 'arXiv',
  title: `Paper ${n} on Poincar\\'e duality`,
  authors: ['Ada Lovelace', 'Kurt G\\"odel'],
  date: '2021-01-0' + n,
  categories: ['math.AT', 'math.GT'],
  abstract: 'A whole abstract. '.repeat(40),
  url: `https://arxiv.org/abs/2101.0000${n}`,
  score: 0.5,
});

const preprint = {
  id: '10.1101/2024.05.17.594727',
  server: 'biorxiv',
  server_name: 'bioRxiv',
  title: 'Mapping type II topoisomerase cleavage',
  authors: ['Ian L. Morgan', 'Keir C. Neuman'],
  date: '2024-05-17',
  categories: ['Biochemistry'],
  abstract: 'Type II topoisomerases form transient breaks.',
  url: 'http://biorxiv.org/lookup/doi/10.1101/2024.05.17.594727',
  doi: '10.1101/2024.05.17.594727',
  published_doi: '10.1093/nar/gkae999',
};

function source(
  answer: (name: string, args: Record<string, unknown>) => unknown,
  isError = false,
  index: 'arxiv' | 'preprints' = 'arxiv',
) {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const client = {
    callTool: (name: string, args: Record<string, unknown>) => {
      calls.push({ name, args });
      const value = answer(name, args);
      if (value instanceof Error) return Promise.reject(value);
      return Promise.resolve({
        text: JSON.stringify(value),
        structured: value,
        isError,
      });
    },
  } as unknown as McpHttpClient;
  return {
    source: new SheafSource(
      emptyPapersConfig,
      () => Promise.reject(new Error('no HTTP')),
      client,
      index,
    ),
    calls,
  };
}

describe('preprints through Sheaf', () => {
  it('searches by meaning and words together, with whole abstracts, and maps each hit to a record', async () => {
    const { source: s, calls } = source(() => ({ hits: [hit(1), hit(2)] }));
    const result = await s.search({
      query: 'cohomology of manifolds',
      page: 1,
      perPage: 10,
      sort: 'relevance',
      yearFrom: 2020,
    });
    expect(calls[0]).toEqual({
      name: 'search_papers',
      args: {
        query: 'cohomology of manifolds',
        mode: 'hybrid',
        limit: 10,
        sort: 'relevance',
        abstract_length: 4000,
        servers: ['arxiv'],
        date_from: '2020-01-01',
      },
    });
    expect(result.records[0]).toMatchObject({
      source: 'arxiv',
      sourceId: '2101.00001',
      rank: 0,
      title: 'Paper 1 on Poincaré duality',
      authors: ['Ada Lovelace', 'Kurt Gödel'],
      firstFamily: 'lovelace',
      year: 2021,
      arxivId: '2101.00001',
      arxivCategory: 'math.AT',
      isOpen: true,
      pdfUrl: 'https://arxiv.org/pdf/2101.00001',
      url: 'https://arxiv.org/abs/2101.00001',
    });
    expect(result.records[0].abstract!.length).toBeGreaterThan(420);
  });

  it('keeps a later page’s slice, asks for the newest when the search is sorted by date, and stops at Sheaf’s ceiling', async () => {
    const { source: s, calls } = source((_name, args) => ({
      hits: Array.from({ length: args.limit as number }, (_, i) =>
        hit((i % 9) + 1),
      ),
    }));
    const page = await s.search({
      query: 'x',
      page: 2,
      perPage: 5,
      sort: 'recent',
    });
    expect(calls[0].args).toMatchObject({ limit: 10, sort: 'newest' });
    expect(page.records.map((r) => r.rank)).toEqual([5, 6, 7, 8, 9]);
    expect(
      (await s.search({ query: 'x', page: 11, perPage: 5, sort: 'relevance' }))
        .records,
    ).toEqual([]);
    expect(
      (await s.search({ query: '  ', page: 1, perPage: 5, sort: 'relevance' }))
        .records,
    ).toEqual([]);
  });

  it('looks up an arXiv id with its published DOI and journal, and leaves other identifiers to the other indexes', async () => {
    const { source: s } = source((name) =>
      name === 'get_paper'
        ? {
            ...hit(3),
            found: true,
            authors: [{ name: 'Emmy Noether', affiliations: [] }],
            published_doi: '10.1000/xyz',
            journal_ref: 'Math. Ann. 1 (2021)',
          }
        : null,
    );
    const [record] = await s.lookup({ kind: 'arxiv', value: '2101.00003' });
    expect(record).toMatchObject({
      doi: '10.1000/xyz',
      venue: 'Math. Ann. 1 (2021)',
      authors: ['Emmy Noether'],
      firstFamily: 'noether',
    });
    expect(await s.lookup({ kind: 'doi', value: '10.1/x' })).toEqual([]);
    expect(
      await source(() => ({ found: false })).source.lookup({
        kind: 'arxiv',
        value: '9999.99999',
      }),
    ).toEqual([]);
  });

  it('searches every other server as Preprints, each record named by its server and keyed by its DOI', async () => {
    const { source: s, calls } = source(
      () => ({ hits: [preprint] }),
      false,
      'preprints',
    );
    const result = await s.search({
      query: 'topoisomerase',
      page: 1,
      perPage: 10,
      sort: 'relevance',
    });
    expect(calls[0].args).toMatchObject({ exclude_servers: ['arxiv'] });
    expect(calls[0].args).not.toHaveProperty('servers');
    expect(result.records[0]).toMatchObject({
      source: 'preprints',
      sourceId: '10.1101/2024.05.17.594727',
      venue: 'bioRxiv',
      doi: '10.1101/2024.05.17.594727',
      arxivId: null,
      pdfUrl: null,
      url: 'http://biorxiv.org/lookup/doi/10.1101/2024.05.17.594727',
      year: 2024,
    });
    const { source: p } = source(
      (name) => (name === 'get_paper' ? { ...preprint, found: true } : null),
      false,
      'preprints',
    );
    expect(
      await p.lookup({ kind: 'doi', value: '10.1101/2024.05.17.594727' }),
    ).toHaveLength(1);
    expect(await p.lookup({ kind: 'arxiv', value: '2101.00001' })).toEqual([]);
    expect(
      await p.lookup({ kind: 'doi', value: '10.48550/arxiv.2101.00001' }),
    ).toEqual([]);
  });

  it('fails as an index fails, never with the search text in the detail', async () => {
    const down = source(() => new Error('connect ECONNREFUSED')).source;
    await expect(
      down.search({
        query: 'secret words',
        page: 1,
        perPage: 5,
        sort: 'relevance',
      }),
    ).rejects.toMatchObject({ kind: 'failed' });
    const refused = source(() => ({ error: 'secret words' }), true).source;
    const error = (await refused
      .search({ query: 'secret words', page: 1, perPage: 5, sort: 'relevance' })
      .catch((e: unknown) => e)) as SourceError;
    expect(error).toBeInstanceOf(SourceError);
    expect(error.message).not.toMatch(/secret/);
  });
});
