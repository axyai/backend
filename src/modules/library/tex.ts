/**
 * TeX in citation fields, both ways. Reading (an import): accents, special characters, and text commands become the letters they stand for, protective braces go, and mathematics between dollar signs (or \( \)) is kept exactly, so the page can typeset it. Writing (an export): letters with accents become TeX accents, the characters TeX reserves are escaped, and mathematics is kept exactly.
 */

const COMBINING: Record<string, string> = {
  '`': '̀',
  "'": '́',
  '^': '̂',
  '~': '̃',
  '=': '̄',
  u: '̆',
  '.': '̇',
  '"': '̈',
  r: '̊',
  H: '̋',
  v: '̌',
  d: '̣',
  c: '̧',
  k: '̨',
  b: '̱',
};

const NAMED: Record<string, string> = {
  ss: 'ß',
  SS: 'SS',
  o: 'ø',
  O: 'Ø',
  aa: 'å',
  AA: 'Å',
  ae: 'æ',
  AE: 'Æ',
  oe: 'œ',
  OE: 'Œ',
  l: 'ł',
  L: 'Ł',
  i: 'ı',
  j: 'ȷ',
  dh: 'ð',
  DH: 'Ð',
  th: 'þ',
  TH: 'Þ',
  ng: 'ŋ',
  NG: 'Ŋ',
  textendash: '–',
  textemdash: '—',
  textquoteright: '’',
  textquoteleft: '‘',
  textquotedblleft: '“',
  textquotedblright: '”',
  textasciitilde: '~',
  textasciicircum: '^',
  textbackslash: '\\',
  textunderscore: '_',
  textbar: '|',
  textless: '<',
  textgreater: '>',
  textdegree: '°',
  textellipsis: '…',
  ldots: '…',
  dots: '…',
  S: '§',
  P: '¶',
  copyright: '©',
  pounds: '£',
  LaTeX: 'LaTeX',
  TeX: 'TeX',
  BibTeX: 'BibTeX',
  AmS: 'AMS',
  slash: '/',
  space: ' ',
  quad: ' ',
  relax: '',
  protect: '',
  noopsort: '',
};

/** Commands whose argument is the text itself (`\emph{x}` is x). */
const TEXT_COMMANDS = new Set([
  'emph',
  'textit',
  'textbf',
  'textsc',
  'textrm',
  'textsf',
  'texttt',
  'textup',
  'textsl',
  'textmd',
  'textnormal',
  'mbox',
  'hbox',
  'url',
  'uppercase',
  'lowercase',
  'MakeUppercase',
  'MakeLowercase',
  'it',
  'bf',
  'sc',
  'em',
  'rm',
  'sf',
  'tt',
  'sl',
  'upshape',
  'nocase',
  'NoCaseChange',
  'href',
]);

/**
 * A value cut into text (even places) and mathematics (odd places): `$$…$$`, `$…$`, `\(…\)`, and `\[…\]`, each up to its first closing mark, tried in that order where one could start. It gives exactly what splitting on the pattern `(\$\$[\s\S]*?\$\$|\$[^$]*\$|\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\])` gives, in time that grows with the length and no faster: the pattern read to the end of the value from every opening mark that had no closing one, so a field of a million `\(` took hours.
 */
export function mathParts(value: string): string[] {
  const parts: string[] = [];
  let pieceStart = 0;
  let at = 0;
  // Once a closing mark is not found after some place, it is not found after any later place either.
  const gone = { $$: false, '\\)': false, '\\]': false };
  const closeAfter = (mark: keyof typeof gone, from: number): number => {
    if (gone[mark]) return -1;
    const found = value.indexOf(mark, from);
    if (found < 0) gone[mark] = true;
    return found;
  };
  while (at < value.length) {
    const char = value[at];
    let end = -1;
    if (char === '$') {
      if (value[at + 1] === '$') {
        const close = closeAfter('$$', at + 2);
        if (close >= 0) end = close + 2;
      }
      if (end < 0) {
        const close = value.indexOf('$', at + 1);
        if (close >= 0) end = close + 1;
      }
    } else if (char === '\\' && value[at + 1] === '(') {
      const close = closeAfter('\\)', at + 2);
      if (close >= 0) end = close + 2;
    } else if (char === '\\' && value[at + 1] === '[') {
      const close = closeAfter('\\]', at + 2);
      if (close >= 0) end = close + 2;
    }
    if (end < 0) {
      at += 1;
      continue;
    }
    parts.push(value.slice(pieceStart, at), value.slice(at, end));
    pieceStart = end;
    at = end;
  }
  parts.push(value.slice(pieceStart));
  return parts;
}

function accent(mark: string, letter: string): string {
  return (letter.replace('\\', '') + COMBINING[mark]).normalize('NFC');
}

/** Escaped characters are parked as a letter between two control characters while braces are removed, then put back. */
const ESCAPED = '&%$#_{}';
const PARKED = 'abcdefg';

/** One stretch of text outside mathematics, read into plain letters. */
function readText(text: string): string {
  let out = text;
  // Accents with the letter braced or bare, inside braces or not: {\'e}, \'{e}, \'e, {\"{o}}, \c{c}, \v s, \'\i.
  for (let pass = 0; pass < 2; pass += 1) {
    out = out
      .replace(
        /\{\\([`'^~="u.rHvdckb])\s*\{?(\\[ij]|[A-Za-z])\}?\}/g,
        (_, mark: string, letter: string) => accent(mark, letter),
      )
      .replace(
        /\\([`'^~=".])\s*\{(\\[ij]|[A-Za-z])\}/g,
        (_, mark: string, letter: string) => accent(mark, letter),
      )
      .replace(
        /\\([`'^~=".])\s*(\\[ij](?![A-Za-z])|[A-Za-z])/g,
        (_, mark: string, letter: string) => accent(mark, letter),
      )
      .replace(
        /\\([urHvdckb])\s*\{(\\[ij]|[A-Za-z])\}/g,
        (_, mark: string, letter: string) => accent(mark, letter),
      )
      .replace(
        /\\([urHvdckb])\s+(\\[ij](?![A-Za-z])|[A-Za-z])/g,
        (_, mark: string, letter: string) => accent(mark, letter),
      );
  }
  out = out
    // Escaped characters.
    .replace(
      /\\([&%$#_{}])/g,
      (_, char: string) => `\uE000${PARKED[ESCAPED.indexOf(char)]}\uE001`,
    )
    // Named letters and symbols: {\ss}, \o{}, \aa, \textendash.
    .replace(/\{\\([A-Za-z]+)\}/g, (whole, name: string) =>
      name in NAMED ? NAMED[name] : whole,
    )
    .replace(/\\([A-Za-z]+)(?:\{\}|(?![A-Za-z]))\s?/g, (whole, name: string) =>
      name in NAMED ? NAMED[name] : whole,
    )
    // \href{address}{text} keeps the text.
    .replace(/\\href\s*\{[^{}]*\}\s*\{([^{}]*)\}/g, '$1');
  // Text commands keep their argument, innermost first.
  for (let pass = 0; pass < 4; pass += 1) {
    out = out.replace(
      /\\([A-Za-z]+)\s*\{([^{}]*)\}/g,
      (whole, name: string, body: string) =>
        TEXT_COMMANDS.has(name) ? body : whole,
    );
    out = out.replace(
      /\{\\(it|bf|sc|em|rm|sf|tt|sl)\s+([^{}]*)\}/g,
      (_, _name: string, body: string) => body,
    );
  }
  out = out
    // An unknown command with an argument keeps the argument; a bare one keeps its name.
    .replace(/\\[A-Za-z]+\s*\{([^{}]*)\}/g, '$1')
    .replace(/\\([A-Za-z]+)\s?/g, '$1')
    // Ligatures and spacing as TeX reads them.
    .replace(/---/g, '—')
    .replace(/--/g, '–')
    .replace(/``/g, '“')
    .replace(/''/g, '”')
    .replace(/(?<!\\)~/g, ' ')
    .replace(/\\[,;:! ]/g, ' ')
    .replace(/\\\\/g, ' ')
    // Protective braces go.
    .replace(/[{}]/g, '')
    .replace(
      /\uE000([a-g])\uE001/g,
      (_, parked: string) => ESCAPED[PARKED.indexOf(parked)],
    );
  return out;
}

/** A field as a person reads it: TeX accents and commands as letters, braces gone, whitespace collapsed; mathematics kept between single dollar signs. */
export function texToUnicode(value: string | null | undefined): string {
  if (!value) return '';
  return (
    // An escaped dollar sign is a dollar, never the edge of mathematics.
    mathParts(value.replace(/\\\$/g, '\uE000c\uE001'))
      .map((part, index) => {
        if (index % 2 === 1) {
          // \( x \) and \[ x \] are written as $x$, which the page typesets.
          if (part.startsWith('\\(') || part.startsWith('\\['))
            return `$${part.slice(2, -2).trim()}$`;
          if (part.startsWith('$$')) return `$${part.slice(2, -2).trim()}$`;
          return part;
        }
        return readText(part);
      })
      .join('')
      .replace(/\s+/g, ' ')
      .trim()
  );
}

const ACCENT_OF: Record<string, string> = Object.fromEntries(
  Object.entries(COMBINING).map(([mark, combining]) => [combining, mark]),
);

const LETTER_TEX: Record<string, string> = {
  ß: '{\\ss}',
  ø: '{\\o}',
  Ø: '{\\O}',
  å: '{\\aa}',
  Å: '{\\AA}',
  æ: '{\\ae}',
  Æ: '{\\AE}',
  œ: '{\\oe}',
  Œ: '{\\OE}',
  ł: '{\\l}',
  Ł: '{\\L}',
  ı: '{\\i}',
  ð: '{\\dh}',
  Ð: '{\\DH}',
  þ: '{\\th}',
  Þ: '{\\TH}',
  '–': '--',
  '—': '---',
  '‘': '`',
  '’': "'",
  '“': '``',
  '”': "''",
  '…': '{\\ldots}',
  '§': '{\\S}',
  '¶': '{\\P}',
  '©': '{\\copyright}',
  '£': '{\\pounds}',
  '\u00A0': '~',
};

/** One letter with its accents as TeX ({\'e}, {\v{s}}), or null when it has none TeX can write. */
function letterToTex(char: string): string | null {
  if (char in LETTER_TEX) return LETTER_TEX[char];
  const parts = char.normalize('NFD');
  if (parts.length < 2) return null;
  let letter = parts[0];
  if (!/[A-Za-z]/.test(letter)) return null;
  const marks = [...parts.slice(1)];
  if (marks.some((mark) => !(mark in ACCENT_OF))) return null;
  // An accent over i or j drops its dot.
  if ((letter === 'i' || letter === 'j') && marks.length)
    letter = `\\${letter}`;
  let out = letter;
  for (const mark of marks) {
    const command = ACCENT_OF[mark];
    out = /[A-Za-z]/.test(command)
      ? `\\${command}{${out}}`
      : `\\${command}${out.startsWith('\\') ? `{${out}}` : out}`;
  }
  return `{${out}}`;
}

/** Text outside mathematics for a BibTeX value: reserved characters escaped and accented letters as TeX accents, so it compiles under plain BibTeX as well as biber. Letters TeX cannot write stay as they are (UTF-8). */
function writeText(text: string): string {
  let out = '';
  for (const char of text.normalize('NFC')) {
    if (char === '\\') out += '{\\textbackslash}';
    else if ('&%#_$'.includes(char)) out += `\\${char}`;
    else if (char === '{' || char === '}') out += `\\${char}`;
    else if (char === '~') out += '{\\textasciitilde}';
    else if (char === '^') out += '{\\textasciicircum}';
    else if (/[\x20-\x7E]/.test(char)) out += char;
    else out += letterToTex(char) ?? char;
  }
  return out;
}

/** Splits a value into stretches outside mathematics (even places) and mathematics (odd places, with its dollar signs). An unpaired dollar sign is text. */
export function splitMath(value: string): string[] {
  const parts: string[] = [];
  let rest = value;
  for (;;) {
    const start = rest.indexOf('$');
    if (start < 0) break;
    const end = rest.indexOf('$', start + 1);
    if (end < 0) break;
    parts.push(rest.slice(0, start), rest.slice(start, end + 1));
    rest = rest.slice(end + 1);
  }
  parts.push(rest);
  return parts;
}

/** A field for a BibTeX value: mathematics kept, everything else escaped. The result never has unbalanced braces. */
export function unicodeToTex(value: string): string {
  return splitMath(value)
    .map((part, index) => {
      if (index % 2 === 1) return balanced(part) ? part : writeText(part);
      return writeText(part);
    })
    .join('');
}

function balanced(text: string): boolean {
  let depth = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '\\') {
      index += 1;
      continue;
    }
    if (char === '{') depth += 1;
    if (char === '}') depth -= 1;
    if (depth < 0) return false;
  }
  return depth === 0;
}

/** A title for BibTeX with the words a style must not lowercase held in braces. In a title written in sentence case every capitalized word after the first is a name (Riemann, Lie, Hilbert) and is protected; in one written in title case only words with capitals past their first letter (SU(2), McKay, K3, AdS) are, since the rest are capitalized for the style. Mathematics is left alone. */
export function protectTitle(title: string): string {
  const parts = splitMath(title);
  const words = parts
    .filter((_, index) => index % 2 === 0)
    .join(' ')
    .split(/\s+/)
    .filter((word) => /\p{L}/u.test(word));
  const capitalized = words
    .slice(1)
    .filter((word) => /^\p{Lu}/u.test(word.replace(/^[^\p{L}]+/u, '')));
  const titleCase =
    words.length > 3 && capitalized.length >= (words.length - 1) * 0.6;
  let first = true;
  return parts
    .map((part, index) => {
      if (index % 2 === 1) {
        first = false;
        return balanced(part) ? part : writeText(part);
      }
      return part
        .split(/(\s+)/)
        .map((word) => {
          if (!word.trim()) return word;
          const isFirst = first;
          first = false;
          const letters = word.replace(/[^\p{L}\p{N}]/gu, '');
          const inner = /\p{Lu}/u.test(letters.slice(1));
          const initial = /^\p{Lu}/u.test(letters);
          const protect = inner || (!titleCase && !isFirst && initial);
          const escaped = writeText(word);
          if (!protect) return escaped;
          // Punctuation stays outside the braces, so "Riemann," keeps its comma where a style expects it.
          const match = /^([“"‘'([]*)(.*?)([.,;:!?”"’']*)$/u.exec(word);
          if (!match || !match[2]) return escaped;
          return `${writeText(match[1])}{${writeText(match[2])}}${writeText(match[3])}`;
        })
        .join('');
    })
    .join('');
}

/** Plain ASCII letters and digits, lowercased: accents dropped, other letters folded where they have an ASCII form (ß to ss, ø to o). */
export function asciiFold(text: string): string {
  return text
    .replace(/ß/g, 'ss')
    .replace(/[øØ]/g, 'o')
    .replace(/[æÆ]/g, 'ae')
    .replace(/[œŒ]/g, 'oe')
    .replace(/[łŁ]/g, 'l')
    .replace(/[đĐðÐ]/g, 'd')
    .replace(/[þÞ]/g, 'th')
    .replace(/ı/g, 'i')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}
