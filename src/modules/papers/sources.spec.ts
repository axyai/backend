import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SourceSearchInput } from './paper.types';
import { SourceError, SourceLimiter, type SourceFetcher } from './source-http';
import { ArxivSource, arxivQuery, parseArxivFeed } from './sources/arxiv';
import { texAccents } from './text';
import {
  CrossrefSource,
  parseCrossrefList,
  parseCrossrefWork,
} from './sources/crossref';
import {
  abstractFromIndex,
  OpenAlexSource,
  parseOpenAlexList,
  parseOpenAlexWork,
} from './sources/openalex';
import {
  parseEFetchAbstracts,
  parseESearch,
  parseESummary,
  pubmedName,
  PubmedSource,
} from './sources/pubmed';
import {
  parseS2List,
  parseS2Paper,
  SemanticScholarSource,
  type S2Paper,
} from './sources/semantic-scholar';
import { emptyPapersConfig, type PapersConfig } from './sources/source';

/** Small real answers recorded from each index (searches for "eigenvalue gaps Wigner matrices" and "Hawking radiation black hole evaporation"; Semantic Scholar's is a lookup of one DOI, because its keyless search pool answered 429 throughout), trimmed of institutions and identifiers nobody reads. */
const fixture = (name: string) =>
  readFileSync(join(__dirname, 'fixtures', name), 'utf8');

const input: SourceSearchInput = {
  query: 'eigenvalue gaps Wigner matrices',
  page: 1,
  perPage: 3,
  sort: 'relevance',
};

function recorder(body: string | ((url: string) => string)) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const fetcher: SourceFetcher = (url, options) => {
    calls.push({ url, headers: options.headers });
    return Promise.resolve({
      status: 200,
      body: typeof body === 'string' ? body : body(url),
    });
  };
  return { calls, fetcher };
}

const withEmail: PapersConfig = {
  ...emptyPapersConfig,
  contactEmail: 'papers@example.org',
};

describe('OpenAlex', () => {
  it('parses a works search into records with arXiv ids found in the locations', () => {
    const { records, total } = parseOpenAlexList(
      fixture('openalex-search.json'),
    );
    expect(total).toBe(12612);
    expect(records).toHaveLength(3);
    expect(records[0]).toMatchObject({
      source: 'openalex',
      sourceId: 'W2905834977',
      rank: 0,
      title: 'Extreme gaps between eigenvalues of Wigner matrices',
      authors: ['Paul Bourgade'],
      firstFamily: 'bourgade',
      year: 2021,
      venue: 'Journal of the European Mathematical Society',
      doi: '10.4171/jems/1141',
      arxivId: '1812.10376',
      citationCount: 60,
      isOpen: true,
    });
    expect(records[0].abstract).toMatch(/^This paper proves universality/);
    expect(records[1]).toMatchObject({
      authors: ['László Erdős', 'Horng‐Tzer Yau', 'Jun O. S. Yin'],
      doi: '10.1016/j.aim.2011.12.010',
      arxivId: '1007.4652',
      abstract: null,
    });
    expect(records[2].pdfUrl).toMatch(
      /^https:\/\/projecteuclid\.org\/.+\.pdf$/,
    );
  });

  it('puts an inverted abstract back in word order', () => {
    expect(
      abstractFromIndex({ gaps: [1], Extreme: [0], 'matrices.': [2] }),
    ).toBe('Extreme gaps matrices.');
  });

  it('asks with the filters and sort, a user agent, and no contact address unless one is configured', async () => {
    const { calls, fetcher } = recorder(fixture('openalex-search.json'));
    await new OpenAlexSource(emptyPapersConfig, fetcher).search({
      ...input,
      page: 2,
      yearFrom: 2010,
      yearTo: 2020,
      openAccess: true,
      sort: 'cited',
    });
    const url = new URL(calls[0].url);
    expect(url.origin + url.pathname).toBe('https://api.openalex.org/works');
    expect(url.searchParams.get('search')).toBe(
      'eigenvalue gaps Wigner matrices',
    );
    expect(url.searchParams.get('filter')).toBe(
      'from_publication_date:2010-01-01,to_publication_date:2020-12-31,open_access.is_oa:true',
    );
    expect(url.searchParams.get('sort')).toBe('cited_by_count:desc');
    expect(url.searchParams.get('page')).toBe('2');
    expect(url.searchParams.get('per_page')).toBe('3');
    expect(url.searchParams.has('api_key')).toBe(false);
    expect(url.searchParams.has('mailto')).toBe(false);
    expect(calls[0].headers['User-Agent']).toBe('Axya/1.0 (paper search)');
  });
});

describe('Crossref', () => {
  it('parses works, dropping JATS from abstracts', () => {
    const { records, total } = parseCrossrefList(
      fixture('crossref-search.json'),
    );
    expect(total).toBe(185318);
    expect(records[1]).toMatchObject({
      source: 'crossref',
      title:
        'Small deviation estimates for the largest eigenvalue of Wigner matrices',
      authors: ['László Erdős', 'Yuanyuan Xu'],
      firstFamily: 'erdos',
      doi: '10.3150/22-bej1490',
      arxivId: null,
      citationCount: 5,
      url: 'https://doi.org/10.3150/22-bej1490',
    });
    expect(records[1].abstract).toMatch(/^We establish precise right-tail/);
    expect(records[1].abstract).not.toMatch(/jats/);
    expect(records[2]).toMatchObject({
      title: 'Wigner ensembles',
      venue: 'Mathematical Surveys and Monographs',
      year: 2011,
    });
  });

  it('keeps volume, issue, and pages for citations, from Crossref and from OpenAlex', () => {
    expect(
      parseCrossrefWork(
        {
          DOI: '10.1007/BF01464225',
          title: ['Idealtheorie in Ringbereichen'],
          volume: '83',
          issue: '1-2',
          page: '24-66',
        },
        0,
      )?.biblio,
    ).toEqual({ volume: '83', issue: '1-2', pages: '24-66' });
    expect(
      parseCrossrefWork(
        { DOI: '10.1007/BF01464225', title: ['Idealtheorie'] },
        0,
      )?.biblio,
    ).toBeNull();
    expect(
      parseOpenAlexWork(
        {
          id: 'https://openalex.org/W1',
          display_name: 'Quantum field theory and the Jones polynomial',
          biblio: {
            volume: '121',
            issue: '3',
            first_page: '351',
            last_page: '399',
          },
        },
        0,
      )?.biblio,
    ).toEqual({ volume: '121', issue: '3', pages: '351-399' });
  });

  it('sends mailto only when configured and stays in the public pool otherwise', async () => {
    const plain = recorder(fixture('crossref-search.json'));
    await new CrossrefSource(emptyPapersConfig, plain.fetcher).search({
      ...input,
      page: 3,
      sort: 'recent',
      yearFrom: 2000,
    });
    const url = new URL(plain.calls[0].url);
    expect(url.searchParams.get('query')).toBe(
      'eigenvalue gaps Wigner matrices',
    );
    expect(url.searchParams.get('offset')).toBe('6');
    expect(url.searchParams.get('rows')).toBe('3');
    expect(url.searchParams.get('sort')).toBe('published');
    expect(url.searchParams.get('filter')).toBe('from-pub-date:2000');
    expect(url.searchParams.has('mailto')).toBe(false);

    const polite = recorder(fixture('crossref-search.json'));
    await new CrossrefSource(withEmail, polite.fetcher).search(input);
    expect(new URL(polite.calls[0].url).searchParams.get('mailto')).toBe(
      'papers@example.org',
    );
    expect(polite.calls[0].headers['User-Agent']).toBe(
      'Axya/1.0 (paper search; mailto:papers@example.org)',
    );
  });
});

describe('arXiv', () => {
  it('parses the Atom feed with versions stripped and the publisher DOI kept', () => {
    const { records, total } = parseArxivFeed(fixture('arxiv-search.xml'));
    expect(total).toBe(12);
    expect(records[0]).toMatchObject({
      source: 'arxiv',
      arxivId: '1812.10376',
      title: 'Extreme gaps between eigenvalues of Wigner matrices',
      authors: ['Paul Bourgade'],
      year: 2018,
      isOpen: true,
      pdfUrl: 'https://arxiv.org/pdf/1812.10376',
      url: 'https://arxiv.org/abs/1812.10376',
    });
    expect(records[2]).toMatchObject({
      arxivId: '2106.10200',
      doi: '10.1007/s00440-022-01156-7',
      venue: 'Probab. Theory Relat. Fields 185, 1183-1218 (2023)',
    });
    // The primary category, not the first cross-list.
    expect(records.map((record) => record.arxivCategory)).toEqual([
      'math.PR',
      'math.PR',
      'math-ph',
    ]);
  });

  it('turns TeX accents into letters outside the math', () => {
    expect(
      texAccents(
        'Erd{\\H o}s, Poincar\\\'e, Schr\\"odinger, G\\"{o}del, \\v{C}ech, and $\\\'x$',
      ),
    ).toBe("Erdős, Poincaré, Schrödinger, Gödel, Čech, and $\\'x$");
    expect(
      parseArxivFeed(fixture('arxiv-search.xml')).records[0].abstract,
    ).toContain('Erdős-Schlein-Yau');
  });

  it('drops the little words a phrase carries, since arXiv requires every word', () => {
    expect(arxivQuery('eigenvalue gaps of Wigner matrices')).toBe(
      'all:eigenvalue AND all:gaps AND all:Wigner AND all:matrices',
    );
  });

  it('builds a query of required words without the syntax characters', () => {
    expect(
      arxivQuery('Noetherian ring: "ascending chain" (condition) AND'),
    ).toBe(
      'all:Noetherian AND all:ring AND all:ascending AND all:chain AND all:condition',
    );
  });

  it('reports a refused query as a failure', () => {
    expect(() =>
      parseArxivFeed(
        '<feed><entry><id>http://arxiv.org/api/errors#bad</id><title>Error</title></entry></feed>',
      ),
    ).toThrow(SourceError);
  });

  it('asks by submission date when years are given', async () => {
    const { calls, fetcher } = recorder(fixture('arxiv-search.xml'));
    await new ArxivSource(emptyPapersConfig, fetcher).search({
      ...input,
      yearFrom: 2015,
      yearTo: 2020,
      sort: 'recent',
    });
    const url = new URL(calls[0].url);
    expect(url.searchParams.get('search_query')).toBe(
      '(all:eigenvalue AND all:gaps AND all:Wigner AND all:matrices) AND submittedDate:[201501010000 TO 202012312359]',
    );
    expect(url.searchParams.get('sortBy')).toBe('submittedDate');
  });
});

describe('Semantic Scholar', () => {
  const paper = JSON.parse(fixture('semantic-scholar-paper.json')) as S2Paper;

  it('parses a paper with its external ids', () => {
    expect(parseS2Paper(paper, 0)).toMatchObject({
      source: 'semantic_scholar',
      title: 'Extreme gaps between eigenvalues of Wigner matrices',
      authors: ['P. Bourgade'],
      firstFamily: 'bourgade',
      year: 2018,
      venue: 'Journal of the European Mathematical Society',
      doi: '10.4171/jems/1141',
      arxivId: '1812.10376',
      citationCount: 77,
      isOpen: true,
    });
  });

  it('parses a search page, which wraps the same paper objects', () => {
    const { records, total } = parseS2List(
      JSON.stringify({ total: 41, offset: 0, next: 1, data: [paper] }),
    );
    expect(total).toBe(41);
    expect(records[0].sourceId).toBe(
      'febffb5659949cbef662a66152341adfdb607a20',
    );
    expect(
      parseS2List(JSON.stringify({ total: 0, offset: 0 })).records,
    ).toEqual([]);
  });

  it('sends the key only when configured, replaces hyphens, and never asks past the thousandth result', async () => {
    const plain = recorder(JSON.stringify({ total: 0, offset: 0 }));
    await new SemanticScholarSource(emptyPapersConfig, plain.fetcher).search({
      ...input,
      query: 'Yang-Mills mass gap',
      openAccess: true,
      yearFrom: 2010,
    });
    expect(plain.calls[0].url).toMatch(/[?&]openAccessPdf$/);
    const url = new URL(plain.calls[0].url);
    expect(url.searchParams.get('query')).toBe('Yang Mills mass gap');
    expect(url.searchParams.get('year')).toBe('2010-');
    expect(plain.calls[0].headers['x-api-key']).toBeUndefined();

    const keyed = recorder(JSON.stringify({ total: 0, offset: 0 }));
    const source = new SemanticScholarSource(
      { ...emptyPapersConfig, semanticScholarKey: 'k' },
      keyed.fetcher,
    );
    await source.search(input);
    expect(keyed.calls[0].headers['x-api-key']).toBe('k');
    await expect(source.search({ ...input, page: 400 })).resolves.toEqual({
      records: [],
      total: 1000,
    });
  });
});

describe('PubMed', () => {
  it('turns PubMed names into given-name-first order', () => {
    expect(pubmedName('Belfaqih IH')).toEqual({
      display: 'I. H. Belfaqih',
      family: 'Belfaqih',
    });
    expect(pubmedName('van der Berg J')).toEqual({
      display: 'J. van der Berg',
      family: 'van der Berg',
    });
  });

  it('parses ESearch then ESummary in ranking order', () => {
    const found = parseESearch(fixture('pubmed-esearch.json'));
    expect(found).toEqual({
      ids: ['41172207', '28585922', '33988411'],
      total: 31,
    });
    const records = parseESummary(fixture('pubmed-esummary.json'), found.ids);
    expect(records.map((record) => record.pmid)).toEqual(found.ids);
    expect(records[1]).toMatchObject({
      title: 'Information loss',
      authors: ['W. G. Unruh', 'R. M. Wald'],
      firstFamily: 'unruh',
      year: 2017,
      doi: '10.1088/1361-6633/aa778e',
      url: 'https://pubmed.ncbi.nlm.nih.gov/28585922/',
      abstract: null,
    });
  });

  it('asks ESearch then ESummary with tool, and email only when configured', async () => {
    const { calls, fetcher } = recorder((url) =>
      url.includes('esearch')
        ? fixture('pubmed-esearch.json')
        : fixture('pubmed-esummary.json'),
    );
    const result = await new PubmedSource(emptyPapersConfig, fetcher).search({
      ...input,
      openAccess: true,
      yearTo: 2020,
    });
    expect(result.records).toHaveLength(3);
    const search = new URL(calls[0].url);
    expect(search.searchParams.get('term')).toBe(
      '(eigenvalue gaps Wigner matrices) AND free full text[sb]',
    );
    expect(search.searchParams.get('tool')).toBe('Axya');
    expect(search.searchParams.has('email')).toBe(false);
    expect(search.searchParams.get('mindate')).toBe('1800');
    expect(search.searchParams.get('maxdate')).toBe('2020');
    expect(new URL(calls[1].url).searchParams.get('id')).toBe(
      '41172207,28585922,33988411',
    );

    const polite = recorder((url) =>
      url.includes('esearch')
        ? fixture('pubmed-esearch.json')
        : fixture('pubmed-esummary.json'),
    );
    await new PubmedSource(withEmail, polite.fetcher).search(input);
    expect(new URL(polite.calls[0].url).searchParams.get('email')).toBe(
      'papers@example.org',
    );
  });
});

describe('PubMed abstracts through EFetch', () => {
  const answers = (url: string) =>
    url.includes('esearch')
      ? fixture('pubmed-esearch.json')
      : url.includes('esummary')
        ? fixture('pubmed-esummary.json')
        : fixture('pubmed-efetch.xml');

  it('reads each abstract by its PMID from PubMed XML', () => {
    const abstracts = parseEFetchAbstracts(fixture('pubmed-efetch.xml'));
    expect([...abstracts.keys()]).toEqual(['41172207', '28585922', '33988411']);
    expect(abstracts.get('28585922')).toMatch(
      /^The complete gravitational collapse of a body in general relativity will result in the formation of a black hole\./,
    );
  });

  it('keeps a structured abstract’s labels, leaves out the copyright line and other abstracts, and takes the article’s own PMID', () => {
    const xml = `<PubmedArticleSet><PubmedArticle><MedlineCitation><PMID Version="1">12345678</PMID><Article><Abstract><AbstractText Label="BACKGROUND" NlmCategory="BACKGROUND">Wigner matrices &amp; their <i>gaps</i>.</AbstractText><AbstractText Label="RESULTS" NlmCategory="RESULTS">The gap is   of order 1/N.</AbstractText><CopyrightInformation>© 2020 The Authors.</CopyrightInformation></Abstract></Article><OtherAbstract Type="Publisher" Language="ger"><AbstractText>Eine Übersetzung.</AbstractText></OtherAbstract><CommentsCorrectionsList><CommentsCorrections RefType="CommentIn"><PMID Version="1">87654321</PMID></CommentsCorrections></CommentsCorrectionsList></MedlineCitation></PubmedArticle><PubmedArticle><MedlineCitation><PMID Version="1">23456789</PMID><Article></Article></MedlineCitation></PubmedArticle></PubmedArticleSet>`;
    const abstracts = parseEFetchAbstracts(xml);
    expect([...abstracts.entries()]).toEqual([
      [
        '12345678',
        'Background: Wigner matrices & their gaps.\n\nResults: The gap is of order 1/N.',
      ],
    ]);
  });

  it('asks EFetch for the page’s ids with tool and gives each record its abstract', async () => {
    const { calls, fetcher } = recorder(answers);
    const result = await new PubmedSource(emptyPapersConfig, fetcher).search(
      input,
    );
    const fetch = new URL(calls[2].url);
    expect(fetch.pathname).toBe('/entrez/eutils/efetch.fcgi');
    expect(Object.fromEntries(fetch.searchParams)).toEqual({
      db: 'pubmed',
      id: '41172207,28585922,33988411',
      retmode: 'xml',
      tool: 'Axya',
    });
    expect(result.records.map((record) => Boolean(record.abstract))).toEqual([
      true,
      true,
      true,
    ]);
  });

  it('still answers with the records when EFetch fails', async () => {
    const fetcher: SourceFetcher = (url) =>
      url.includes('efetch')
        ? Promise.reject(new SourceError('timeout', 'slow'))
        : Promise.resolve({ status: 200, body: answers(url) });
    const result = await new PubmedSource(emptyPapersConfig, fetcher).search(
      input,
    );
    expect(result.records).toHaveLength(3);
    expect(result.records.every((record) => record.abstract === null)).toBe(
      true,
    );
  });
});

describe('the limiter behind every source', () => {
  it('leaves an index out for a while after it answers 429', async () => {
    let calls = 0;
    const fetcher: SourceFetcher = () => {
      calls += 1;
      return Promise.reject(new SourceError('rate_limited', 'status 429', 429));
    };
    const source = new OpenAlexSource(emptyPapersConfig, fetcher);
    await expect(source.search(input)).rejects.toMatchObject({
      kind: 'rate_limited',
    });
    await expect(source.search(input)).rejects.toMatchObject({
      kind: 'rate_limited',
    });
    expect(calls).toBe(1);
  });
});

describe('SourceLimiter', () => {
  it('spaces starts by the interval, one at a time, and gives up when no turn comes before the deadline', async () => {
    const limiter = new SourceLimiter(120, 1);
    const starts: number[] = [];
    const task = () => {
      starts.push(Date.now());
      return Promise.resolve();
    };
    const far = Date.now() + 5_000;
    await Promise.all([limiter.run(task, far), limiter.run(task, far)]);
    expect(starts[1] - starts[0]).toBeGreaterThanOrEqual(110);
    await expect(limiter.run(task, Date.now() + 20)).rejects.toMatchObject({
      kind: 'rate_limited',
    });
  });
});
