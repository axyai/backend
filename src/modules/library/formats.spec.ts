import 'reflect-metadata';
import {
  baseCiteKey,
  chooseCiteKey,
  uniqueCiteKey,
  type CitationRecord,
} from './citation';
import { parseBibtex, type ParsedEntry } from './bibtex';
import { parseCsl } from './csl';
import { toBibtex, toCsl, toRis } from './export';
import {
  bibtexName,
  bibtexNames,
  familyFirst,
  familyName,
  splitName,
} from './names';
import { looksLikeRis, parseRis } from './ris';
import { asciiFold, protectTitle, texToUnicode, unicodeToTex } from './tex';

const ok = (entries: ParsedEntry[]) =>
  entries.flatMap((entry) => (entry.ok ? [entry.record] : []));

/** A file as people's .bib files really look: exported from several tools over years, with comments, macros, odd delimiters, and TeX everywhere. Every work is real and cited correctly. */
const MESSY_BIB = String.raw`% Encoding: UTF-8
This line is not in any entry and is ignored.

@Comment{jabref-meta: databaseType:bibtex;}

@string{ ma = "Math. Ann." }
@STRING(cmp = {Comm. Math. Phys.})
@string{springer = "Springer" # "-Verlag"}

@preamble{ "\newcommand{\noopsort}[1]{}" }

@Article{Noether1921,
  Author   = {Noether, Emmy},
  Title    = {Idealtheorie in {R}ingbereichen},
  Journal  = ma,
  Year     = 1921,
  Volume   = {83},
  Number   = {1--2},
  Pages    = {24--66},
  DOI      = {10.1007/BF01464225},
  month    = mar,
}

@article{hilbert1890,
  author = "D. Hilbert",
  title = "{\"U}ber die {T}heorie der algebraischen {F}ormen",
  journal = ma,
  volume = "36",
  pages = "473--534",
  year = "1890",
  doi = "10.1007/BF01208503"
}

@article( witten1989quantum ,
  author={Witten, Edward},
  title={Quantum field theory and the {J}ones polynomial},
  journal=cmp, volume={121}, number={3}, pages={351--399}, year={1989},
  publisher=springer,
  doi={10.1007/BF01217730}
)

@misc{maldacena1997,
      title={The Large $N$ Limit of Superconformal Field Theories and Supergravity},
      author={Juan Martin Maldacena},
      year={1997},
      eprint={hep-th/9711200},
      archivePrefix={arXiv},
      primaryClass={hep-th}
}

@article{tavel,
  author = {Noether, Emmy and Tavel, M. A.},
  title = {Invariant Variation Problems},
  journal = {arXiv preprint arXiv:physics/0503066},
  year = {2005}
}

@book{waerden,
  author    = {van der Waerden, Bartel Leendert},
  title     = {Moderne {A}lgebra},
  publisher = springer,
  address   = {Berlin},
  year      = {1930},
  % a comment between fields
  edition   = {1}
}

@inproceedings{atiyah88,
  author = {Atiyah, Michael F.},
  title = {Topological quantum field theories},
  booktitle = {Publications Math\'ematiques de l'IH{\'E}S},
  volume = 68, pages = {175--186}, year = 1988,
  doi = {https://doi.org/10.1007/BF02698547},
}

@article{yangmills,
  author = {Yang, C. N. and Mills, R. L.},
  title = {Conservation of Isotopic Spin and Isotopic Gauge Invariance},
  journal = {Phys. Rev.},
  volume = {96}, issue = {1}, pages = {191--195},
  year = {1954}, doi = {10.1103/PhysRev.96.191},
  url = {https://link.aps.org/doi/10.1103/PhysRev.96.191},
  annote = {The non-abelian gauge field: $F_{\mu\nu} = \partial_\mu A_\nu - \partial_\nu A_\mu + [A_\mu, A_\nu]$.}
}

@article{broken,
  author = {Somebody},
  title = {This entry {never closes its brace,
  year = 2001
}

@article{notitle,
  author = {Euler, Leonhard},
  year = 1748
}

@article{poincare1895,
  author = {Poincar\'{e}, Henri},
  title = {Analysis situs},
  journal = {Journal de l'{\'E}cole Polytechnique},
  volume = {1}, pages = {1--123}, year = 1895
}

@article{kovalevskaya,
  author = {Kowalevski, Sophie},
  title = {Sur le probl{\`e}me de la rotation d'un corps solide autour d'un point fixe},
  journal = {Acta Math.}, volume = 12, pages = {177--232}, year = 1889,
  doi = {10.1007/BF02592182}
}
`;

describe('BibTeX import', () => {
  const entries = parseBibtex(MESSY_BIB);
  const records = ok(entries);
  const byKey = (key: string) => records.find((record) => record.key === key)!;

  it('reads every entry, skipping comments, the preamble, and macros', () => {
    expect(
      entries.map((entry) => (entry.ok ? entry.record.key : `!${entry.key}`)),
    ).toEqual([
      'Noether1921',
      'hilbert1890',
      'witten1989quantum',
      'maldacena1997',
      'tavel',
      'waerden',
      'atiyah88',
      'yangmills',
      '!broken',
      '!notitle',
      'poincare1895',
      'kovalevskaya',
    ]);
  });

  it('expands macros, joins with #, and reads bare numbers and month macros', () => {
    const noether = byKey('Noether1921');
    expect(noether.venue).toBe('Math. Ann.');
    expect(noether.year).toBe(1921);
    expect(noether.month).toBe(3);
    expect(noether.issue).toBe('1–2');
    expect(noether.pages).toBe('24–66');
    expect(byKey('witten1989quantum').publisher).toBe('Springer-Verlag');
    expect(byKey('witten1989quantum').venue).toBe('Comm. Math. Phys.');
  });

  it('turns TeX accents and protective braces into letters', () => {
    expect(byKey('hilbert1890').title).toBe(
      'Über die Theorie der algebraischen Formen',
    );
    expect(byKey('Noether1921').title).toBe('Idealtheorie in Ringbereichen');
    expect(byKey('atiyah88').venue).toBe(
      "Publications Mathématiques de l'IHÉS",
    );
    expect(byKey('poincare1895').authors).toEqual(['Henri Poincaré']);
    expect(byKey('poincare1895').venue).toBe(
      "Journal de l'École Polytechnique",
    );
    expect(byKey('kovalevskaya').title).toBe(
      "Sur le problème de la rotation d'un corps solide autour d'un point fixe",
    );
  });

  it('keeps mathematics exactly, for the page to typeset', () => {
    expect(byKey('maldacena1997').title).toBe(
      'The Large $N$ Limit of Superconformal Field Theories and Supergravity',
    );
    expect(byKey('yangmills').note).toBe(
      'The non-abelian gauge field: $F_{\\mu\\nu} = \\partial_\\mu A_\\nu - \\partial_\\nu A_\\mu + [A_\\mu, A_\\nu]$.',
    );
  });

  it('reads names in both orders, with particles and initials', () => {
    expect(byKey('waerden').authors).toEqual([
      'Bartel Leendert van der Waerden',
    ]);
    expect(byKey('hilbert1890').authors).toEqual(['D. Hilbert']);
    expect(byKey('yangmills').authors).toEqual(['C. N. Yang', 'R. L. Mills']);
    expect(byKey('tavel').authors).toEqual(['Emmy Noether', 'M. A. Tavel']);
  });

  it('finds identifiers wherever a file puts them', () => {
    expect(byKey('Noether1921').doi).toBe('10.1007/BF01464225');
    expect(byKey('atiyah88').doi).toBe('10.1007/BF02698547');
    expect(byKey('maldacena1997').arxivId).toBe('hep-th/9711200');
    expect(byKey('maldacena1997').arxivCategory).toBe('hep-th');
    expect(byKey('maldacena1997').type).toBe('preprint');
    expect(byKey('tavel').arxivId).toBe('physics/0503066');
    expect(byKey('tavel').type).toBe('preprint');
    expect(byKey('tavel').venue).toBeNull();
  });

  it('maps entry types and the fields each needs', () => {
    expect(byKey('waerden').type).toBe('book');
    expect(byKey('waerden').edition).toBe('1');
    expect(byKey('atiyah88').type).toBe('conference');
    expect(byKey('yangmills').issue).toBe('1');
  });

  it('says why an entry could not be read, and carries on', () => {
    const broken = entries.find((entry) => !entry.ok && entry.key === 'broken');
    expect(broken && !broken.ok && broken.reason).toMatch(/never closed/);
    const notitle = entries.find(
      (entry) => !entry.ok && entry.key === 'notitle',
    );
    expect(notitle && !notitle.ok && notitle.reason).toBe(
      'The entry has no title.',
    );
    expect(notitle?.line).toBeGreaterThan(1);
  });

  it('reads an empty file and a file of comments as no entries', () => {
    expect(parseBibtex('')).toEqual([]);
    expect(parseBibtex('% nothing\n@comment{x}\n')).toEqual([]);
  });

  it('keeps reading after an entry that is never closed at all', () => {
    const entries = parseBibtex(
      '@article{a, title = {One}, year = 2000\n\n@article{b, title = {Two}, year = 2001}\n',
    );
    expect(ok(entries).map((record) => record.title)).toEqual(['One', 'Two']);
  });

  it('reads Windows line ends and a byte-order mark', () => {
    const entries = parseBibtex(
      '\uFEFF@article{a,\r\n  title = {Lie groups},\r\n  year = {1950}\r\n}\r\n',
    );
    expect(ok(entries)[0]).toMatchObject({
      key: 'a',
      title: 'Lie groups',
      year: 1950,
    });
  });
});

describe('TeX in fields', () => {
  it('reads accents in every spelling', () => {
    expect(
      texToUnicode(
        "Erd{\\H o}s, G{\\\"o}del, \\v{C}ech, \\c{c}a, {\\ss}, {\\o}, \\'{\\i}, Lu{\\'\\i}s",
      ),
    ).toBe('Erdős, Gödel, Čech, ça, ß, ø, í, Luís');
    expect(
      texToUnicode('\\emph{Moduli} of \\textbf{curves} --- and \\& \\% \\$5'),
    ).toBe('Moduli of curves — and & % $5');
  });

  it('writes accents, reserved characters, and keeps mathematics', () => {
    expect(unicodeToTex('Poincaré & Gödel 50% #1 a_b')).toBe(
      'Poincar{\\\'e} \\& G{\\"o}del 50\\% \\#1 a\\_b',
    );
    expect(unicodeToTex('The $\\mathfrak{sl}_2$ case')).toBe(
      'The $\\mathfrak{sl}_2$ case',
    );
    expect(unicodeToTex('Erdős–Rényi')).toBe("Erd{\\H{o}}s--R{\\'e}nyi");
  });

  it('round-trips letters with accents', () => {
    for (const text of [
      'Poincaré',
      'Gödel',
      'Erdős',
      'Čech',
      'ł',
      'Kähler',
      'Ramanujan',
      'Noether–Lefschetz',
    ])
      expect(texToUnicode(unicodeToTex(text))).toBe(text);
  });

  it('protects names in a sentence-case title, and acronyms in a title-case one', () => {
    expect(protectTitle('Lie groups and the Riemann hypothesis')).toBe(
      'Lie groups and the {Riemann} hypothesis',
    );
    expect(protectTitle('Quantum Field Theory and the Jones Polynomial')).toBe(
      'Quantum Field Theory and the Jones Polynomial',
    );
    expect(protectTitle('Monopoles and four-manifolds')).toBe(
      'Monopoles and four-manifolds',
    );
    expect(
      protectTitle('Instantons on $\\mathbb{R}^4$ and SU(2) bundles'),
    ).toBe('Instantons on $\\mathbb{R}^4$ and {SU(2)} bundles');
  });

  it('folds to ASCII for keys', () => {
    expect(asciiFold('Gödel-Łoś Æther')).toBe('godellosaether');
  });
});

describe('names', () => {
  it('splits display names with particles and suffixes', () => {
    expect(splitName('Bartel Leendert van der Waerden')).toEqual({
      given: 'Bartel Leendert',
      family: 'van der Waerden',
      suffix: '',
      literal: false,
    });
    expect(splitName('Martin Luther King Jr.')).toEqual({
      given: 'Martin Luther',
      family: 'King',
      suffix: 'Jr.',
      literal: false,
    });
    expect(splitName('Euclid')).toMatchObject({ given: '', family: 'Euclid' });
    expect(splitName('ATLAS Collaboration').literal).toBe(true);
    expect(familyName('Bartel Leendert van der Waerden')).toBe('Waerden');
    expect(familyFirst('Emmy Noether')).toBe('Noether, Emmy');
  });

  it('reads BibTeX names in all three forms', () => {
    expect(bibtexName('Noether, Emmy')).toBe('Emmy Noether');
    expect(bibtexName('Ludwig van Beethoven')).toBe('Ludwig van Beethoven');
    expect(bibtexName('King, Jr., Martin Luther')).toBe(
      'Martin Luther King Jr.',
    );
    expect(bibtexName('{ATLAS Collaboration}')).toBe('ATLAS Collaboration');
    expect(bibtexName('others')).toBeNull();
    expect(bibtexNames('Atiyah, M. F. and Bott, R. and others')).toEqual([
      'M. F. Atiyah',
      'R. Bott',
    ]);
    expect(bibtexNames('{Barnes and Noble}')).toEqual(['Barnes and Noble']);
  });
});

describe('citation keys', () => {
  it('builds family, year, and the first word that says something', () => {
    expect(
      baseCiteKey({
        authors: ['Emmy Noether'],
        year: 1921,
        title: 'Idealtheorie in Ringbereichen',
      }),
    ).toBe('noether1921idealtheorie');
    expect(
      baseCiteKey({
        authors: ['Juan Maldacena'],
        year: 1997,
        title: 'The Large $N$ limit of superconformal field theories',
      }),
    ).toBe('maldacena1997large');
    expect(
      baseCiteKey({
        authors: ['B. L. van der Waerden'],
        year: 1930,
        title: 'Moderne Algebra',
      }),
    ).toBe('waerden1930moderne');
    expect(
      baseCiteKey({
        authors: ['David Hilbert'],
        year: 1890,
        title: 'Über die Theorie der algebraischen Formen',
      }),
    ).toBe('hilbert1890theorie');
    expect(
      baseCiteKey({ authors: [], year: null, title: 'On $K$-theory' }),
    ).toBe('anontheory');
  });

  it('de-duplicates with letters, then numbers, without regard to case', () => {
    const taken = new Set<string>(['witten1989quantum']);
    expect(uniqueCiteKey('Witten1989quantum', taken)).toBe(
      'Witten1989quantuma',
    );
    expect(uniqueCiteKey('witten1989quantum', taken)).toBe(
      'witten1989quantumb',
    );
    for (let n = 0; n < 24; n += 1) uniqueCiteKey('witten1989quantum', taken);
    expect(uniqueCiteKey('witten1989quantum', taken)).toBe(
      'witten1989quantum2',
    );
  });

  it("keeps a file's own key when it is valid and free", () => {
    const taken = new Set<string>(['taken']);
    expect(
      chooseCiteKey(
        { key: 'Noether:1921', authors: [], year: null, title: 'x' },
        taken,
      ),
    ).toBe('Noether:1921');
    expect(
      chooseCiteKey(
        {
          key: 'TAKEN',
          authors: ['Emmy Noether'],
          year: 1918,
          title: 'Invariante Variationsprobleme',
        },
        taken,
      ),
    ).toBe('noether1918invariante');
    expect(
      chooseCiteKey(
        {
          key: 'has space',
          authors: ['Emmy Noether'],
          year: 1918,
          title: 'Invariante Variationsprobleme',
        },
        taken,
      ),
    ).toBe('noether1918invariantea');
  });
});

describe('RIS import', () => {
  const RIS = [
    '\uFEFFTY  - JOUR',
    'AU  - Noether, Emmy',
    'TI  - Idealtheorie in Ringbereichen',
    'JO  - Mathematische Annalen',
    'VL  - 83',
    'IS  - 1',
    'SP  - 24',
    'EP  - 66',
    'PY  - 1921/03/01',
    'DO  - 10.1007/BF01464225',
    'N1  - Ascending chains: every chain $I_1 \\subseteq I_2 \\subseteq \\cdots$ stops.',
    'KW  - commutative algebra',
    'KW  - ideals',
    'ER  - ',
    '',
    'TY - JOUR',
    'A1 - Wigner, E.',
    'T1 - On unitary representations of the inhomogeneous Lorentz group',
    'JF - Annals of Mathematics',
    'VL - 40',
    'SP - 149-204',
    'Y1 - 1939',
    'UR - https://doi.org/10.2307/1968551',
    'AB - The irreducible unitary representations',
    '  are classified by mass and spin.',
    'ER -',
    'TY  - UNPB',
    'AU  - Maldacena, Juan',
    'TI  - The large $N$ limit of superconformal field theories and supergravity',
    'PY  - 1997',
    'UR  - https://arxiv.org/abs/hep-th/9711200',
    'ER  - ',
    'TY  - JOUR',
    'AU  - Nobody, A.',
    'PY  - 2000',
    'ER  - ',
    'TY  - BOOK',
    'AU  - Weyl, Hermann',
    'TI  - The Classical Groups',
    'PB  - Princeton University Press',
    'PY  - 1939',
  ].join('\r\n');

  const entries = parseRis(RIS);
  const records = ok(entries);

  it('reads every record, the last without ER, and reports one without a title', () => {
    expect(entries).toHaveLength(5);
    expect(records.map((record) => record.title?.slice(0, 20))).toEqual([
      'Idealtheorie in Ring',
      'On unitary represent',
      'The large $N$ limit ',
      'The Classical Groups',
    ]);
    const missing = entries.find((entry) => !entry.ok);
    expect(missing && !missing.ok && missing.reason).toMatch(/no title/);
  });

  it('maps tags and their alternatives onto fields', () => {
    const [noether, wigner, maldacena, weyl] = records;
    expect(noether).toMatchObject({
      authors: ['Emmy Noether'],
      venue: 'Mathematische Annalen',
      volume: '83',
      issue: '1',
      pages: '24–66',
      year: 1921,
      month: 3,
      doi: '10.1007/BF01464225',
      keywords: ['commutative algebra', 'ideals'],
    });
    expect(noether.note).toContain('$I_1 \\subseteq I_2');
    expect(wigner).toMatchObject({
      authors: ['E. Wigner'],
      venue: 'Annals of Mathematics',
      pages: '149–204',
      doi: '10.2307/1968551',
      abstract:
        'The irreducible unitary representations are classified by mass and spin.',
    });
    expect(maldacena).toMatchObject({
      type: 'preprint',
      arxivId: 'hep-th/9711200',
    });
    expect(weyl).toMatchObject({
      type: 'book',
      publisher: 'Princeton University Press',
    });
  });

  it('tells RIS from BibTeX', () => {
    expect(looksLikeRis(RIS)).toBe(true);
    expect(looksLikeRis(MESSY_BIB)).toBe(false);
  });
});

describe('export', () => {
  const records = ok(parseBibtex(MESSY_BIB));

  it('writes BibTeX that reads back to the same works', () => {
    const text = toBibtex(records, { note: true });
    const back = ok(parseBibtex(text));
    expect(back).toHaveLength(records.length);
    back.forEach((record, index) => {
      const before = records[index];
      expect(record.key).toBe(before.key);
      expect(record.title).toBe(before.title);
      expect(record.authors).toEqual(before.authors);
      expect(record.year).toBe(before.year);
      expect(record.doi).toBe(before.doi);
      expect(record.arxivId).toBe(before.arxivId);
      expect(record.venue).toBe(before.venue);
      expect(record.pages).toBe(before.pages);
      expect(record.note).toBe(before.note);
    });
  });

  it('writes a correct entry for a paper and for a preprint', () => {
    const noether = records.find((record) => record.key === 'Noether1921')!;
    expect(toBibtex([noether])).toBe(
      [
        '@article{Noether1921,',
        '  author  = {Noether, Emmy},',
        '  title   = {Idealtheorie in {Ringbereichen}},',
        '  journal = {Math. Ann.},',
        '  volume  = {83},',
        '  number  = {1--2},',
        '  pages   = {24--66},',
        '  year    = {1921},',
        '  month   = mar,',
        '  doi     = {10.1007/BF01464225},',
        '}',
        '',
      ].join('\n'),
    );
    const maldacena = records.find((record) => record.key === 'maldacena1997')!;
    const entry = toBibtex([maldacena]);
    expect(entry).toMatch(/^@misc\{maldacena1997,/);
    expect(entry).toContain('eprint        = {hep-th/9711200}');
    expect(entry).toContain('archivePrefix = {arXiv}');
    expect(entry).toContain('primaryClass  = {hep-th}');
    expect(entry).toContain(
      'title         = {The Large $N$ Limit of Superconformal Field Theories and Supergravity}',
    );
  });

  it('writes DOIs as they are, since styles link them verbatim', () => {
    const record: CitationRecord = {
      ...records[0],
      key: 'k',
      doi: '10.1007/978-3-0348-9078-6_11',
      note: null,
    };
    expect(toBibtex([record])).toContain(
      'doi     = {10.1007/978-3-0348-9078-6_11},',
    );
  });

  it('escapes what TeX reserves and writes names family first', () => {
    const record: CitationRecord = {
      ...records[0],
      key: 'x',
      title: 'Rings & modules: 100% of $\\mathbb{Z}$_2',
      authors: [
        'Bartel Leendert van der Waerden',
        'Henri Poincaré',
        'ATLAS Collaboration',
        'José García López',
      ],
      note: null,
      month: null,
    };
    const entry = toBibtex([record]);
    expect(entry).toContain(
      "author  = {van der Waerden, Bartel Leendert and Poincar{\\'e}, Henri and {ATLAS Collaboration} and L{\\'o}pez, Jos{\\'e} Garc{\\'{\\i}}a}",
    );
    expect(entry).toContain('Rings \\& modules: 100\\% of $\\mathbb{Z}$\\_2');
    const back = ok(parseBibtex(entry))[0];
    expect(back.authors).toEqual([
      'Bartel Leendert van der Waerden',
      'Henri Poincaré',
      'ATLAS Collaboration',
      'José García López',
    ]);
    expect(back.title).toBe('Rings & modules: 100% of $\\mathbb{Z}$_2');
  });

  it('writes RIS that reads back to the same works', () => {
    const back = ok(parseRis(toRis(records, { note: true, abstract: true })));
    expect(back).toHaveLength(records.length);
    back.forEach((record, index) => {
      const before = records[index];
      expect(record.title).toBe(before.title);
      expect(record.authors).toEqual(before.authors);
      expect(record.year).toBe(before.year);
      expect(record.doi).toBe(before.doi);
      expect(record.arxivId).toBe(before.arxivId);
      expect(record.pages).toBe(before.pages);
      expect(record.key).toBe(before.key);
    });
  });

  it('writes CSL JSON that reads back to the same works', () => {
    const json = toCsl(records);
    const items = JSON.parse(json) as Array<Record<string, unknown>>;
    expect(items[0]).toMatchObject({
      id: 'Noether1921',
      type: 'article-journal',
      title: 'Idealtheorie in Ringbereichen',
      author: [{ family: 'Noether', given: 'Emmy' }],
      'container-title': 'Math. Ann.',
      page: '24-66',
      DOI: '10.1007/BF01464225',
      issued: { 'date-parts': [[1921, 3]] },
    });
    const back = ok(parseCsl(json)!);
    back.forEach((record, index) => {
      const before = records[index];
      expect(record.title).toBe(before.title);
      expect(record.authors).toEqual(before.authors);
      expect(record.year).toBe(before.year);
      expect(record.doi).toBe(before.doi);
      expect(record.arxivId).toBe(before.arxivId);
      expect(record.key).toBe(before.key);
    });
  });

  it('answers null for text that is not JSON', () => {
    expect(parseCsl('@article{x}')).toBeNull();
  });
});
