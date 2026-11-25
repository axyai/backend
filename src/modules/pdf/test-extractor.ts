/**
 * The test extractor for scanned PDFs: scripted pages with no extraction service called, so a scan can be uploaded, read page by page with its progress, searched, and cited on a development machine without a provider, as the test transcriber does for a recording (modules/recordings/test-transcriber.ts). It never looks at the file: a page's words depend only on its number, and the first line of every page says what it is. The script is Riemann's 1859 paper on the number of primes below a given size, a paper people do read as a scan, with its formulas in TeX as the real service gives them. It exists only outside production (optical-client.service.ts decides, and this refuses on its own as well).
 */

/** What a paper's `text_reader` says when its pages are scripted. */
export const TEST_EXTRACTOR = 'test';

/** The first line of every scripted page, after its number. */
export const TEST_PAGE_NOTICE =
  'no extraction service is set up here, so these words are scripted.';

/** Riemann, "Ueber die Anzahl der Primzahlen unter einer gegebenen Grösse" (1859), step by step, as the extraction service writes mathematics: TeX between `\(` and `\)`. */
export const SCRIPT = [
  "Riemann starts from Euler's product \\(\\prod_p (1 - p^{-s})^{-1} = \\sum_{n \\ge 1} n^{-s}\\), valid for \\(\\operatorname{Re}(s) > 1\\), and writes \\(\\zeta(s)\\) for the function both sides define.",
  'From \\(\\int_0^\\infty e^{-nx} x^{s-1}\\,dx = \\Gamma(s)\\, n^{-s}\\) he obtains \\(\\Gamma(s)\\,\\zeta(s) = \\int_0^\\infty \\frac{x^{s-1}}{e^x - 1}\\,dx\\).',
  'A contour integral then continues \\(\\zeta(s)\\) to the whole plane, with a single simple pole at \\(s = 1\\), and shows that \\(\\zeta(-2n) = 0\\) for every \\(n \\ge 1\\).',
  'The functional equation follows: \\(\\pi^{-s/2}\\,\\Gamma(s/2)\\,\\zeta(s)\\) is unchanged when \\(s\\) is replaced by \\(1 - s\\).',
  'Writing \\(s = \\tfrac{1}{2} + it\\), he sets \\(\\xi(t) = \\tfrac{1}{2}\\, s(s-1)\\,\\pi^{-s/2}\\,\\Gamma(s/2)\\,\\zeta(s)\\), an even entire function of \\(t\\).',
  'The number of zeros of \\(\\xi\\) whose real part lies between \\(0\\) and \\(T\\) is about \\[\\frac{T}{2\\pi}\\log\\frac{T}{2\\pi} - \\frac{T}{2\\pi}.\\]',
  'He remarks that it is very probable that all zeros of \\(\\xi(t)\\) are real, that is, that every nontrivial zero of \\(\\zeta\\) has real part \\(\\tfrac{1}{2}\\), and sets the proof aside.',
  'The primes enter through \\(J(x) = \\sum_{n \\ge 1} \\frac{1}{n}\\,\\pi(x^{1/n})\\), for which \\(\\log\\zeta(s) = s\\int_1^\\infty J(x)\\,x^{-s-1}\\,dx\\).',
  'Inverting the integral gives, for \\(x > 1\\), \\[J(x) = \\operatorname{Li}(x) - \\sum_\\rho \\operatorname{Li}(x^\\rho) - \\log 2 + \\int_x^\\infty \\frac{dt}{t\\,(t^2 - 1)\\log t},\\] the sum running over the nontrivial zeros \\(\\rho\\).',
  'Möbius inversion recovers the primes themselves: \\(\\pi(x) = \\sum_{n \\ge 1} \\frac{\\mu(n)}{n}\\, J(x^{1/n})\\).',
];

/** Sentences on one scripted page. */
const SENTENCES_A_PAGE = 4;

/** The scripted words of the pages from `first` to `last`, both included, as the extraction service answers them. */
export function testPages(
  first: number,
  last: number,
  production = process.env.NODE_ENV === 'production',
): Array<{ page: number; text: string }> {
  if (production)
    throw new Error('The test extractor does not exist in production.');
  const pages: Array<{ page: number; text: string }> = [];
  for (let page = first; page <= last; page++) {
    const start = ((page - 1) * SENTENCES_A_PAGE) % SCRIPT.length;
    const lines = Array.from(
      { length: SENTENCES_A_PAGE },
      (_unused, offset) => SCRIPT[(start + offset) % SCRIPT.length],
    );
    pages.push({
      page,
      text: [
        `Test extraction of page ${page}: ${TEST_PAGE_NOTICE}`,
        ...lines,
      ].join('\n\n'),
    });
  }
  return pages;
}
