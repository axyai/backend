/**
 * The libraries: the tester's own, eighteen real papers in four folders with tags, reading states, stars, and notes with mathematics, one of them brought in by a Zotero sync; and the invariant theory project's, shared by its members. Each paper is cited as published, with the DOI or arXiv id it really has (none invented); a paper with neither (Riemann 1859, a book) is the library's own row, as an import keeps it. Pure.
 */

export interface CataloguePaper {
  title: string;
  authors: string[];
  year: number;
  venue: string | null;
  doi?: string;
  arxiv?: string;
  /** arXiv's primary category, for a paper on arXiv. */
  category?: string;
  details?: Record<string, string>;
  /** Kept as the library's own row (no DOI or arXiv id the indexes know). */
  own?: boolean;
  /** The arXiv paper of papers.ts, or the scan, whose PDF the item opens in its chat. */
  pdf?: 'grover' | 'maynard' | 'scan';
}

export const PAPERS: Record<string, CataloguePaper> = {
  grover1996: {
    title: 'A fast quantum mechanical algorithm for database search',
    authors: ['Lov K. Grover'],
    year: 1996,
    venue:
      'Proceedings of the 28th Annual ACM Symposium on Theory of Computing',
    doi: '10.1145/237814.237866',
    arxiv: 'quant-ph/9605043',
    category: 'quant-ph',
    details: { pages: '212–219' },
    pdf: 'grover',
  },
  bbbv1997: {
    title: 'Strengths and Weaknesses of Quantum Computing',
    authors: [
      'Charles H. Bennett',
      'Ethan Bernstein',
      'Gilles Brassard',
      'Umesh Vazirani',
    ],
    year: 1997,
    venue: 'SIAM Journal on Computing',
    doi: '10.1137/S0097539796300933',
    arxiv: 'quant-ph/9701001',
    category: 'quant-ph',
    details: { volume: '26', issue: '5', pages: '1510–1523' },
  },
  bbht1998: {
    title: 'Tight bounds on quantum searching',
    authors: ['Michel Boyer', 'Gilles Brassard', 'Peter Høyer', 'Alain Tapp'],
    year: 1998,
    venue: 'Fortschritte der Physik',
    arxiv: 'quant-ph/9605034',
    category: 'quant-ph',
    details: { volume: '46', issue: '4-5', pages: '493–505' },
  },
  shor1997: {
    title:
      'Polynomial-Time Algorithms for Prime Factorization and Discrete Logarithms on a Quantum Computer',
    authors: ['Peter W. Shor'],
    year: 1997,
    venue: 'SIAM Journal on Computing',
    doi: '10.1137/S0097539795293172',
    arxiv: 'quant-ph/9508027',
    category: 'quant-ph',
    details: { volume: '26', issue: '5', pages: '1484–1509' },
  },
  feynman1982: {
    title: 'Simulating physics with computers',
    authors: ['Richard P. Feynman'],
    year: 1982,
    venue: 'International Journal of Theoretical Physics',
    doi: '10.1007/BF02650179',
    details: { volume: '21', issue: '6-7', pages: '467–488' },
  },
  riemann1859: {
    title: 'Ueber die Anzahl der Primzahlen unter einer gegebenen Grösse',
    authors: ['Bernhard Riemann'],
    year: 1859,
    venue:
      'Monatsberichte der Königlichen Preußischen Akademie der Wissenschaften zu Berlin',
    own: true,
    details: { type: 'article', pages: '671–680' },
    pdf: 'scan',
  },
  hardyLittlewood1923: {
    title:
      "Some problems of 'Partitio numerorum'; III: On the expression of a number as a sum of primes",
    authors: ['G. H. Hardy', 'J. E. Littlewood'],
    year: 1923,
    venue: 'Acta Mathematica',
    doi: '10.1007/BF02403921',
    details: { volume: '44', pages: '1–70' },
  },
  gpy2009: {
    title: 'Primes in tuples I',
    authors: ['Daniel A. Goldston', 'János Pintz', 'Cem Y. Yıldırım'],
    year: 2009,
    venue: 'Annals of Mathematics',
    doi: '10.4007/annals.2009.170.819',
    arxiv: 'math/0508185',
    category: 'math.NT',
    details: { volume: '170', issue: '2', pages: '819–862' },
  },
  zhang2014: {
    title: 'Bounded gaps between primes',
    authors: ['Yitang Zhang'],
    year: 2014,
    venue: 'Annals of Mathematics',
    doi: '10.4007/annals.2014.179.3.7',
    details: { volume: '179', issue: '3', pages: '1121–1174' },
  },
  maynard2015: {
    title: 'Small gaps between primes',
    authors: ['James Maynard'],
    year: 2015,
    venue: 'Annals of Mathematics',
    doi: '10.4007/annals.2015.181.1.7',
    arxiv: '1311.4600',
    category: 'math.NT',
    details: { volume: '181', issue: '1', pages: '383–413' },
    pdf: 'maynard',
  },
  greenTao2008: {
    title: 'The primes contain arbitrarily long arithmetic progressions',
    authors: ['Ben Green', 'Terence Tao'],
    year: 2008,
    venue: 'Annals of Mathematics',
    doi: '10.4007/annals.2008.167.481',
    arxiv: 'math/0404188',
    category: 'math.NT',
    details: { volume: '167', issue: '2', pages: '481–547' },
  },
  mcshane1998: {
    title: 'Simple geodesics and a series constant over Teichmüller space',
    authors: ['Greg McShane'],
    year: 1998,
    venue: 'Inventiones Mathematicae',
    doi: '10.1007/s002220050235',
    details: { volume: '132', issue: '3', pages: '607–632' },
  },
  mirzakhani2007: {
    title:
      'Simple geodesics and Weil-Petersson volumes of moduli spaces of bordered Riemann surfaces',
    authors: ['Maryam Mirzakhani'],
    year: 2007,
    venue: 'Inventiones Mathematicae',
    doi: '10.1007/s00222-006-0013-2',
    details: { volume: '167', issue: '1', pages: '179–222' },
  },
  mirzakhani2008: {
    title:
      'Growth of the number of simple closed geodesics on hyperbolic surfaces',
    authors: ['Maryam Mirzakhani'],
    year: 2008,
    venue: 'Annals of Mathematics',
    doi: '10.4007/annals.2008.168.97',
    details: { volume: '168', issue: '1', pages: '97–125' },
  },
  farbMargalit2012: {
    title: 'A Primer on Mapping Class Groups',
    authors: ['Benson Farb', 'Dan Margalit'],
    year: 2012,
    venue: null,
    own: true,
    details: {
      type: 'book',
      publisher: 'Princeton University Press',
      isbn: '9780691147949',
    },
  },
  hilbert1890: {
    title: 'Ueber die Theorie der algebraischen Formen',
    authors: ['David Hilbert'],
    year: 1890,
    venue: 'Mathematische Annalen',
    doi: '10.1007/BF01208503',
    details: { volume: '36', issue: '4', pages: '473–534' },
  },
  hilbert1893: {
    title: 'Ueber die vollen Invariantensysteme',
    authors: ['David Hilbert'],
    year: 1893,
    venue: 'Mathematische Annalen',
    doi: '10.1007/BF01444162',
    details: { volume: '42', issue: '3', pages: '313–373' },
  },
  noether1915: {
    title: 'Der Endlichkeitssatz der Invarianten endlicher Gruppen',
    authors: ['Emmy Noether'],
    year: 1915,
    venue: 'Mathematische Annalen',
    doi: '10.1007/BF01456821',
    details: { volume: '77', issue: '1', pages: '89–92' },
  },
  nagata1959: {
    title: 'On the 14-th Problem of Hilbert',
    authors: ['Masayoshi Nagata'],
    year: 1959,
    venue: 'American Journal of Mathematics',
    doi: '10.2307/2372927',
    details: { volume: '81', issue: '3', pages: '766–772' },
  },
  haboush1975: {
    title: 'Reductive Groups are Geometrically Reductive',
    authors: ['William J. Haboush'],
    year: 1975,
    venue: 'Annals of Mathematics',
    doi: '10.2307/1970974',
    details: { volume: '102', issue: '1', pages: '67–83' },
  },
};

export interface LibraryItemSpec {
  ref: string;
  folders?: string[];
  tags?: string[];
  read_status?: 'unread' | 'reading' | 'read';
  starred?: boolean;
  note?: string | null;
  /** Days before the run it was added. */
  day: number;
  /** Brought in by the tester's Zotero sync, from this collection. */
  zotero?: { key: string; collection: string };
}

export interface LibrarySpec {
  key: string;
  /** A person's key, or for a project's library its project key with `project: true`. */
  owner: string;
  project?: boolean;
  folders: { key: string; name: string; parent?: string; zotero?: string }[];
  tags: { key: string; name: string; color: string }[];
  items: LibraryItemSpec[];
}

const r = String.raw;

export const LIBRARIES: LibrarySpec[] = [
  {
    key: 'razz',
    owner: 'razz',
    folders: [
      { key: 'quantum', name: 'Quantum search' },
      { key: 'primes', name: 'Primes' },
      { key: 'gaps', name: 'Small gaps', parent: 'primes' },
      { key: 'surfaces', name: 'Hyperbolic surfaces' },
      // A Zotero collection, brought in as a folder by the sync.
      { key: 'mcg', name: 'Mapping class groups', zotero: 'QX7MCG2B' },
    ],
    tags: [
      { key: 'classic', name: 'Classic', color: 'amber' },
      { key: 'seminar', name: 'For the seminar', color: 'blue' },
      { key: 'technique', name: 'Technique', color: 'purple' },
      { key: 'reread', name: 'To reread', color: 'red' },
    ],
    items: [
      {
        ref: 'grover1996',
        folders: ['quantum'],
        tags: ['classic', 'seminar'],
        read_status: 'read',
        starred: true,
        day: 3,
        note: r`One iteration is a rotation by $2\theta$ with $\sin\theta = 1/\sqrt N$; after about $\frac{\pi}{4}\sqrt N$ iterations the marked item has probability close to $1$.`,
      },
      {
        ref: 'bbbv1997',
        folders: ['quantum'],
        tags: ['technique'],
        read_status: 'read',
        day: 5,
        note: r`The hybrid argument: any quantum algorithm needs $\Omega(\sqrt N)$ oracle queries for unstructured search, so Grover is optimal.`,
      },
      {
        ref: 'bbht1998',
        folders: ['quantum'],
        tags: ['technique'],
        read_status: 'reading',
        day: 5,
      },
      {
        ref: 'shor1997',
        folders: ['quantum'],
        tags: ['classic'],
        read_status: 'read',
        day: 18,
      },
      {
        ref: 'feynman1982',
        folders: ['quantum'],
        tags: ['classic'],
        read_status: 'unread',
        day: 18,
      },
      {
        ref: 'riemann1859',
        folders: ['primes'],
        tags: ['classic'],
        read_status: 'read',
        starred: true,
        day: 6,
        note: r`Page 2: it is very probable that all zeros of $\xi(t)$ are real, that is, every nontrivial zero of $\zeta(s)$ has real part $\tfrac12$.`,
      },
      {
        ref: 'hardyLittlewood1923',
        folders: ['primes'],
        tags: ['classic', 'reread'],
        read_status: 'reading',
        day: 30,
      },
      {
        ref: 'gpy2009',
        folders: ['primes', 'gaps'],
        tags: ['technique'],
        read_status: 'read',
        day: 25,
      },
      {
        ref: 'zhang2014',
        folders: ['primes', 'gaps'],
        read_status: 'read',
        day: 25,
        note: r`$\liminf (p_{n+1} - p_n) < 7 \times 10^7$, from a Bombieri–Vinogradov estimate beyond $x^{1/2}$ for smooth moduli.`,
      },
      {
        ref: 'maynard2015',
        folders: ['primes', 'gaps'],
        tags: ['technique', 'seminar'],
        read_status: 'read',
        starred: true,
        day: 9,
        note: r`Weights $\big(\sum_{d_i \mid n + h_i} \lambda_{d_1, \dots, d_k}\big)^2$ with $\lambda$ a smooth function of the $\log d_i/\log R$; with the level $\tfrac12$ of Bombieri–Vinogradov, $M_k > 4m$ gives $\liminf (p_{n+m} - p_n) < \infty$. $M_{105} > 4$ gives the bound $600$, and $M_k$ grows like $\log k$, so every $m$ is reached.`,
      },
      {
        ref: 'greenTao2008',
        folders: ['primes'],
        read_status: 'unread',
        day: 12,
      },
      {
        ref: 'mcshane1998',
        folders: ['surfaces'],
        tags: ['classic'],
        read_status: 'read',
        day: 7,
        note: r`$\sum_\gamma \frac{1}{1 + e^{\ell(\gamma)}} = \frac12$ over the simple closed geodesics of any once-punctured hyperbolic torus.`,
      },
      {
        ref: 'mirzakhani2007',
        folders: ['surfaces'],
        tags: ['technique', 'seminar'],
        read_status: 'reading',
        starred: true,
        day: 7,
        note: r`$V_{g,n}(L)$ is a polynomial in $L_1^2, \dots, L_n^2$ of degree $3g - 3 + n$, found by integrating McShane's identity over moduli space.`,
      },
      {
        ref: 'mirzakhani2008',
        folders: ['surfaces'],
        tags: ['classic'],
        read_status: 'read',
        day: 7,
        note: r`$s_X(L) \sim n_X L^{6g-6+2n}$, where $n_X$ is the Thurston volume of the laminations of length at most $1$ on $X$, divided by its integral over moduli space.`,
      },
      {
        ref: 'farbMargalit2012',
        folders: ['mcg'],
        read_status: 'reading',
        day: 9,
        zotero: { key: 'M4RG7PRM', collection: 'QX7MCG2B' },
      },
      { ref: 'hilbert1890', tags: ['classic'], read_status: 'read', day: 30 },
      {
        ref: 'noether1915',
        tags: ['classic'],
        read_status: 'read',
        day: 30,
        note: r`For a finite group in characteristic $0$, $k[V]^G$ is generated by invariants of degree at most $|G|$.`,
      },
      { ref: 'nagata1959', tags: ['reread'], read_status: 'unread', day: 2 },
    ],
  },
  {
    key: 'project-invariants',
    owner: 'invariants',
    project: true,
    folders: [
      { key: 'fg', name: 'Finite generation' },
      { key: 'counter', name: 'Counterexamples' },
    ],
    tags: [{ key: 'seminar', name: 'Seminar reading', color: 'teal' }],
    items: [
      {
        ref: 'hilbert1890',
        folders: ['fg'],
        tags: ['seminar'],
        read_status: 'read',
        starred: true,
        day: 38,
        note: r`The basis theorem applied to the ideal generated by the invariants of positive degree, then the Reynolds operator: $k[V]^G = k[f_1, \dots, f_r]$.`,
      },
      { ref: 'hilbert1893', folders: ['fg'], read_status: 'reading', day: 38 },
      {
        ref: 'noether1915',
        folders: ['fg'],
        tags: ['seminar'],
        read_status: 'read',
        day: 36,
      },
      { ref: 'haboush1975', folders: ['fg'], read_status: 'unread', day: 20 },
      {
        ref: 'nagata1959',
        folders: ['counter'],
        tags: ['seminar'],
        read_status: 'reading',
        starred: true,
        day: 20,
        note: r`A linear action of a subgroup of $\mathbb{G}_a^{16}$, built from $16$ general points of $\mathbb{P}^2$, whose ring of invariants is not finitely generated.`,
      },
    ],
  },
];
