import 'reflect-metadata';
import { applyFilters, mergeRecords, publicPaper, rankPapers } from './merge';
import type { SourceRecord } from './paper.types';

function record(
  partial: Partial<SourceRecord> & Pick<SourceRecord, 'source' | 'title'>,
): SourceRecord {
  return {
    sourceId: `${partial.source}-${partial.title}`,
    rank: 0,
    authors: [],
    firstFamily: null,
    year: null,
    venue: null,
    abstract: null,
    doi: null,
    arxivId: null,
    pmid: null,
    citationCount: null,
    isOpen: false,
    pdfUrl: null,
    url: null,
    ...partial,
  };
}

/** Bourgade's paper as four indexes describe it: the journal version (OpenAlex, Crossref), the preprint (arXiv), and Semantic Scholar's record holding both ids. */
const bourgade = [
  record({
    source: 'crossref',
    rank: 4,
    title: 'EXTREME GAPS BETWEEN EIGENVALUES OF WIGNER MATRICES',
    doi: '10.4171/JEMS/1141',
    authors: ['Paul Bourgade'],
    firstFamily: 'bourgade',
    year: 2021,
    venue: 'Journal of the European Mathematical Society',
    citationCount: 52,
  }),
  record({
    source: 'arxiv',
    rank: 0,
    title: 'Extreme gaps between eigenvalues of Wigner matrices',
    arxivId: '1812.10376',
    authors: ['Paul Bourgade'],
    firstFamily: 'bourgade',
    year: 2018,
    venue: 'arXiv',
    abstract:
      'This paper proves universality of the distribution of the smallest and largest gaps between eigenvalues of generalized Wigner matrices.',
    isOpen: true,
    pdfUrl: 'https://arxiv.org/pdf/1812.10376',
  }),
  record({
    source: 'semantic_scholar',
    rank: 1,
    title: 'Extreme gaps between eigenvalues of Wigner matrices',
    doi: '10.4171/jems/1141',
    arxivId: '1812.10376',
    authors: ['P. Bourgade'],
    firstFamily: 'bourgade',
    year: 2018,
    citationCount: 77,
    abstract: 'This paper proves universality.',
  }),
  record({
    source: 'openalex',
    rank: 0,
    title: 'Extreme gaps between eigenvalues of Wigner matrices',
    doi: '10.4171/jems/1141',
    authors: ['Paul Bourgade'],
    firstFamily: 'bourgade',
    year: 2021,
    venue: 'Journal of the European Mathematical Society',
    citationCount: 60,
    isOpen: true,
  }),
];

describe('merging the same paper from several indexes', () => {
  it('joins records by DOI case-insensitively and by arXiv id, transitively', () => {
    const [paper, ...rest] = mergeRecords(bourgade);
    expect(rest).toEqual([]);
    expect(publicPaper(paper)).toEqual({
      id: 'doi:10.4171/jems/1141',
      title: 'Extreme gaps between eigenvalues of Wigner matrices',
      authors: ['Paul Bourgade'],
      year: 2021,
      venue: 'Journal of the European Mathematical Society',
      abstract:
        'This paper proves universality of the distribution of the smallest and largest gaps between eigenvalues of generalized Wigner matrices.',
      doi: '10.4171/JEMS/1141',
      arxiv_id: '1812.10376',
      arxiv_category: null,
      biblio: null,
      pmid: null,
      sources: ['openalex', 'crossref', 'arxiv', 'semantic_scholar'],
      citation_count: 77,
      open_access: {
        is_open: true,
        pdf_url: 'https://arxiv.org/pdf/1812.10376',
      },
      url: 'https://doi.org/10.4171/JEMS/1141',
    });
  });

  it('joins by title, first author, and year when no identifier is shared, and not when the year differs', () => {
    const pubmed = record({
      source: 'pubmed',
      title: 'Information loss.'.replace(/\.$/, ''),
      pmid: '28585922',
      authors: ['W. G. Unruh', 'R. M. Wald'],
      firstFamily: 'unruh',
      year: 2017,
    });
    const openalex = record({
      source: 'openalex',
      sourceId: 'W1',
      title: 'Information Loss',
      authors: ['William G. Unruh', 'Robert M. Wald'],
      firstFamily: 'unruh',
      year: 2017,
      citationCount: 300,
    });
    const other = record({
      source: 'crossref',
      title: 'Information loss',
      doi: '10.1000/other',
      firstFamily: 'unruh',
      year: 1995,
    });
    const merged = mergeRecords([pubmed, openalex, other]);
    expect(merged).toHaveLength(2);
    const joined = merged.find((paper) => paper.sources.length === 2)!;
    expect(joined).toMatchObject({
      id: 'pmid:28585922',
      authors: ['William G. Unruh', 'Robert M. Wald'],
      citation_count: 300,
    });
  });

  it('falls back to the index id when nothing else identifies a paper', () => {
    const [paper] = mergeRecords([
      record({
        source: 'semantic_scholar',
        sourceId: 'abc123',
        title: 'A note',
      }),
    ]);
    expect(paper.id).toBe('s2:abc123');
  });
});

describe('ranking', () => {
  const agreed = [
    record({
      source: 'openalex',
      rank: 3,
      title: 'Agreed',
      doi: '10.1/a',
      year: 2001,
      citationCount: 5,
    }),
    record({
      source: 'crossref',
      rank: 3,
      title: 'Agreed',
      doi: '10.1/a',
      year: 2001,
    }),
  ];
  const alone = record({
    source: 'openalex',
    rank: 0,
    title: 'Alone',
    doi: '10.1/b',
    year: 2020,
    citationCount: 900,
  });
  const old = record({
    source: 'arxiv',
    rank: 1,
    title: 'Unknown year',
    arxivId: '2401.00001',
  });

  it('puts what several indexes agree on above what one index ranked a little higher', () => {
    expect(
      rankPapers(mergeRecords([...agreed, alone, old]), 'relevance').map(
        (paper) => paper.title,
      ),
    ).toEqual(['Agreed', 'Alone', 'Unknown year']);
  });

  it('sorts by year or by citations when asked, unknowns last', () => {
    const merged = mergeRecords([...agreed, alone, old]);
    expect(rankPapers(merged, 'recent').map((paper) => paper.title)).toEqual([
      'Alone',
      'Agreed',
      'Unknown year',
    ]);
    expect(rankPapers(merged, 'cited').map((paper) => paper.title)).toEqual([
      'Alone',
      'Agreed',
      'Unknown year',
    ]);
  });

  it('filters by year and open access after merging, keeping unknown years', () => {
    const merged = mergeRecords([...agreed, alone, old]);
    expect(
      applyFilters(merged, { yearFrom: 2010 })
        .map((paper) => paper.title)
        .sort(),
    ).toEqual(['Alone', 'Unknown year']);
    expect(
      applyFilters(merged, { openAccess: true }).map((paper) => paper.title),
    ).toEqual(['Unknown year']);
  });
});

describe('titles and names sent in capitals', () => {
  it('are shown in title case when no index spells them properly', () => {
    const [paper] = mergeRecords([
      record({
        source: 'crossref',
        title:
          'EIGENVALUE VARIANCE BOUNDS FOR WIGNER AND COVARIANCE RANDOM MATRICES',
        doi: '10.1142/s2010326312500074',
        authors: ['S. DALLAPORTA'],
      }),
    ]);
    expect(paper.title).toBe(
      'Eigenvalue Variance Bounds for Wigner and Covariance Random Matrices',
    );
    expect(paper.authors).toEqual(['S. Dallaporta']);
  });
});

describe('abstracts', () => {
  it("prefer arXiv's, which keeps the TeX, over a longer one rebuilt from words", () => {
    const [paper] = mergeRecords([
      record({
        source: 'openalex',
        title: 'Quantitative gap universality for Wigner matrices',
        arxivId: '2507.20442',
        abstract:
          'We obtain the explicit rate of convergence N−1 2+ε for the gaps between eigenvalues of generalized Wigner matrices, and more words besides.',
      }),
      record({
        source: 'arxiv',
        title: 'Quantitative gap universality for Wigner matrices',
        arxivId: '2507.20442',
        abstract:
          'We obtain the explicit rate of convergence $N^{-1/2 + ε}$ for the gaps.',
      }),
    ]);
    expect(paper.abstract).toBe(
      'We obtain the explicit rate of convergence $N^{-1/2 + ε}$ for the gaps.',
    );
  });
});
