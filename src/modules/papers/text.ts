const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

/** Decodes the XML and HTML entities the indexes leave in titles and abstracts. */
export function decodeEntities(text: string): string {
  return text.replace(
    /&(#x[0-9a-f]+|#\d+|[a-z]+);/gi,
    (whole, body: string) => {
      if (body[0] === '#') {
        const code =
          body[1] === 'x' || body[1] === 'X'
            ? parseInt(body.slice(2), 16)
            : parseInt(body.slice(1), 10);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : whole;
      }
      return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
    },
  );
}

/** Plain text from an index's field: markup (JATS, HTML) removed, entities decoded, whitespace collapsed. Null for nothing. */
export function plainText(value: string | null | undefined): string | null {
  if (!value) return null;
  const text = decodeEntities(
    value
      .replace(/<jats:title>[^<]*<\/jats:title>/gi, ' ')
      .replace(/<\/?[a-z][^>]*>/gi, ' '),
  )
    .replace(/\s+/g, ' ')
    .trim();
  return text || null;
}

/** A title as shown: plain text without the full stop PubMed ends every title with. */
export function cleanTitle(value: string | null | undefined): string | null {
  const text = plainText(value);
  if (!text) return null;
  return text.replace(/(?<![.]{2})\.$/, '').trim() || null;
}

/** True for a title written in capitals throughout, which some publishers send to Crossref. */
export function isShouting(title: string): boolean {
  const letters = title.replace(/[^\p{L}]/gu, '');
  return letters.length > 8 && letters === letters.toUpperCase();
}

/** The family name in a display name written given name first ("Emmy Noether" gives "Noether"). */
export function familyOf(name: string): string | null {
  const parts = name.trim().split(/\s+/);
  return parts.length ? parts[parts.length - 1] : null;
}

export function yearOf(value: unknown): number | null {
  const year =
    typeof value === 'number'
      ? value
      : typeof value === 'string'
        ? parseInt(value, 10)
        : NaN;
  return Number.isInteger(year) && year > 1000 && year < 3000 ? year : null;
}

const SMALL_WORDS = new Set([
  'a',
  'an',
  'and',
  'as',
  'at',
  'by',
  'for',
  'from',
  'in',
  'into',
  'of',
  'on',
  'or',
  'the',
  'to',
  'via',
  'with',
]);
const ROMAN = /^(?=[IVXLC]+$)C{0,3}(XC|XL|L?X{0,3})(IX|IV|V?I{0,3})$/;

/** Text some publishers send in capitals throughout, in title case instead: little words lowercased after the first, Roman numerals and words with digits kept. Proper names come out capitalized, which sentence case would lose. */
export function unshout(text: string): string {
  let first = true;
  return text.replace(/[\p{L}\p{N}'’]+/gu, (word) => {
    const lower = word.toLowerCase();
    const isFirst = first;
    first = false;
    if (/\d/.test(word) || (word.length > 1 && ROMAN.test(word))) return word;
    if (!isFirst && SMALL_WORDS.has(lower)) return lower;
    return lower.charAt(0).toUpperCase() + lower.slice(1);
  });
}

const COMBINING: Record<string, string> = {
  '`': '̀',
  "'": '́',
  '^': '̂',
  '~': '̃',
  '=': '̄',
  u: '̆',
  '.': '̇',
  '"': '̈',
  H: '̋',
  v: '̌',
  c: '̧',
};
const LETTERS: Record<string, string> = {
  o: 'ø',
  O: 'Ø',
  ss: 'ß',
  aa: 'å',
  AA: 'Å',
  ae: 'æ',
  AE: 'Æ',
  l: 'ł',
  L: 'Ł',
  i: 'ı',
};

/** TeX accents in the words around the math (arXiv writes Erd{\H o}s and Poincar\'e), as the letters they stand for. Math between dollar signs is left alone, for the page to typeset. */
export function texAccents(text: string): string {
  const accent = (mark: string, letter: string) =>
    (letter + COMBINING[mark]).normalize('NFC');
  return text
    .split(/(\$[^$]*\$)/)
    .map((part) => {
      if (part.startsWith('$') && part.endsWith('$') && part.length > 1)
        return part;
      return part
        .replace(
          /\{\\([`'^"~=.])\s*\{?([A-Za-z])\}?\}/g,
          (_, mark: string, letter: string) => accent(mark, letter),
        )
        .replace(
          /\{\\([Hcvu])\s*\{?([A-Za-z])\}?\}/g,
          (_, mark: string, letter: string) => accent(mark, letter),
        )
        .replace(
          /\\([`'^"~=.])\{?([A-Za-z])\}?/g,
          (_, mark: string, letter: string) => accent(mark, letter),
        )
        .replace(
          /\\([Hcvu])\{([A-Za-z])\}/g,
          (_, mark: string, letter: string) => accent(mark, letter),
        )
        .replace(
          /\{\\(ss|aa|AA|ae|AE|o|O|l|L|i)\}/g,
          (_, name: string) => LETTERS[name],
        );
    })
    .join('');
}
