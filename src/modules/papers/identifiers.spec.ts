import 'reflect-metadata';
import {
  cleanArxivId,
  cleanDoi,
  parseIdentifier,
  titleKey,
} from './identifiers';

describe('reading a pasted identifier', () => {
  it.each([
    ['10.1007/BF01475864', { kind: 'doi', value: '10.1007/bf01475864' }],
    ['doi:10.4171/JEMS/1141', { kind: 'doi', value: '10.4171/jems/1141' }],
    [
      'https://doi.org/10.1103/PhysRevLett.126.171101',
      { kind: 'doi', value: '10.1103/physrevlett.126.171101' },
    ],
    [
      'dx.doi.org/10.1016/j.aim.2011.12.010',
      { kind: 'doi', value: '10.1016/j.aim.2011.12.010' },
    ],
    [
      'https://doi.org/10.48550/arXiv.1812.10376',
      { kind: 'arxiv', value: '1812.10376' },
    ],
    ['10.48550/arXiv.2507.20442', { kind: 'arxiv', value: '2507.20442' }],
    ['1812.10376v3', { kind: 'arxiv', value: '1812.10376' }],
    ['arXiv:2507.20442', { kind: 'arxiv', value: '2507.20442' }],
    ['hep-th/9901001', { kind: 'arxiv', value: 'hep-th/9901001' }],
    [
      'https://arxiv.org/abs/1812.10376v2',
      { kind: 'arxiv', value: '1812.10376' },
    ],
    [
      'https://arxiv.org/pdf/1007.4652.pdf',
      { kind: 'arxiv', value: '1007.4652' },
    ],
    [
      'arxiv.org/abs/hep-th/9711200',
      { kind: 'arxiv', value: 'hep-th/9711200' },
    ],
    ['PMID: 28585922', { kind: 'pmid', value: '28585922' }],
    ['28585922', { kind: 'pmid', value: '28585922' }],
    [
      'https://pubmed.ncbi.nlm.nih.gov/41172207/',
      { kind: 'pmid', value: '41172207' },
    ],
    [
      'https://www.ncbi.nlm.nih.gov/pubmed/33988411',
      { kind: 'pmid', value: '33988411' },
    ],
  ])('reads %s', (input, expected) => {
    expect(parseIdentifier(input)).toEqual(expected);
  });

  it.each([
    'eigenvalue gaps Wigner matrices',
    'Hawking radiation',
    '1998',
    'https://example.org/10.1007/x',
    'https://arxiv.org/list/math.PR/new',
    '',
  ])('leaves %p to be searched as words', (input) => {
    expect(parseIdentifier(input)).toBeNull();
  });

  it('keeps arXiv DataCite DOIs out of the DOI field and strips versions', () => {
    expect(cleanDoi('https://doi.org/10.48550/arxiv.1812.10376')).toBeNull();
    expect(cleanArxivId('https://doi.org/10.48550/arxiv.1812.10376')).toBe(
      '1812.10376',
    );
    expect(cleanArxivId('2401.01234v12')).toBe('2401.01234');
  });

  it('reduces titles for matching without caring about case, accents, markup, or punctuation', () => {
    expect(
      titleKey(
        'Rigidity of eigenvalues of <i>generalized</i> Wigner matrices.',
      ),
    ).toBe(titleKey('RIGIDITY OF EIGENVALUES OF GENERALIZED WIGNER MATRICES'));
    expect(titleKey('Erdős–Yau')).toBe('erdos yau');
  });
});
