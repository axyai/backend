/**
 * From a question to a search, and from a page to the passage a model reads: the words a search is made of (no extra model call; the question's own content words, its quoted phrases kept), and the part of a long page that bears on them, chosen by how many of the search's words each window holds. Pure, so every rule is tested.
 */

const STOP = new Set(
  'a about above after again against all also am an and any are as at be because been before being below between both but by can could did do does doing down during each few for from further had has have having he her here hers herself him himself his how i if in into is it its itself just let me more most my myself no nor not now of off on once only or other our ours ourselves out over own please same she should so some such tell than that the their theirs them themselves then there these they this those through to too under until up very was we were what when where which while who whom why will with would you your yours yourself yourselves explain show give find search look paper papers web online source sources say says said know think thing things way ways mean means use used using want need does did done get got make made like'.split(
    ' ',
  ),
);

/** The magic words of the local test model, which never go into a search. */
export const BRACKET_WORDS = /\[[a-z][a-z-]{1,30}\]/gi;

/** The most words, and characters, a search is made of. */
const QUERY_WORDS = 12;
const QUERY_CHARS = 200;

/** A search made from a question: its quoted phrases kept whole, then its content words in order, without the small words, the local model's bracket words, or mathematics markup. Null when nothing is left. */
export function queryOf(question: string): string | null {
  let text = question.replace(BRACKET_WORDS, ' ');
  const phrases: string[] = [];
  text = text.replace(/["“”]([^"“”]{3,80})["“”]/g, (_whole, phrase: string) => {
    phrases.push(`"${phrase.trim()}"`);
    return ' ';
  });
  text = text
    .replace(/\$\$[\s\S]*?\$\$|\$[^$]*\$/g, ' ')
    .replace(/\\[a-zA-Z]+/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ');
  const words: string[] = [];
  for (const word of text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}'’-]+/gu, ' ')
    .split(/\s+/)) {
    const clean = word.replace(/^['’-]+|['’-]+$/g, '');
    if (clean.length < 2 || STOP.has(clean) || words.includes(clean)) continue;
    words.push(clean);
  }
  const query = [...phrases, ...words.slice(0, QUERY_WORDS)].join(' ').trim();
  return query ? query.slice(0, QUERY_CHARS).trim() : null;
}

/** The words of a search a passage is scored by. */
export function termsOf(query: string): string[] {
  return [
    ...new Set(
      query
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
        .split(/\s+/)
        .filter((word) => word.length > 1 && !STOP.has(word)),
    ),
  ];
}

/** How well a piece of text answers the terms: each distinct term found counts most, repeats a little. */
export function scoreText(text: string, terms: readonly string[]): number {
  if (!terms.length) return 0;
  const lower = text.toLowerCase();
  let score = 0;
  for (const term of terms) {
    let count = 0;
    let at = lower.indexOf(term);
    while (at >= 0 && count < 6) {
      count += 1;
      at = lower.indexOf(term, at + term.length);
    }
    if (count) score += 1 + Math.log2(count);
  }
  return score / terms.length;
}

/** The passage a model reads from a page: the run of whole paragraphs, at most `maxChars` long, that holds the search's words best (the page's start when none do). A paragraph longer than the window is cut at a sentence. */
export function bestPassage(
  text: string,
  query: string,
  maxChars = 1_600,
): string {
  const terms = termsOf(query);
  const paragraphs = text
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph.length > 0)
    .flatMap((paragraph) =>
      paragraph.length <= maxChars
        ? [paragraph]
        : splitSentences(paragraph, maxChars),
    );
  // A heading or a byline (a few words, no full stop) is not a passage, unless the page has nothing else.
  const prose = paragraphs.filter(
    (paragraph) =>
      /[.!?:;”"’)]$/.test(paragraph) || paragraph.split(/\s+/).length >= 12,
  );
  if (prose.length) paragraphs.splice(0, paragraphs.length, ...prose);
  if (!paragraphs.length) return '';
  let best = { score: -1, from: 0, to: 0 };
  for (let from = 0; from < paragraphs.length; from++) {
    let length = 0;
    let to = from;
    while (
      to < paragraphs.length &&
      length + paragraphs[to].length <= maxChars
    ) {
      length += paragraphs[to].length + 2;
      to += 1;
    }
    if (to === from) to = from + 1;
    const window = paragraphs.slice(from, to).join('\n\n');
    // A short paragraph of the page's start (a title, a byline) is not the best place unless it scores clearly better.
    const score = scoreText(window, terms) + (from === 0 ? 0.01 : 0);
    if (score > best.score) best = { score, from, to };
  }
  return paragraphs.slice(best.from, best.to).join('\n\n').slice(0, maxChars);
}

/** A long paragraph as pieces of whole sentences, each at most `max` characters. */
function splitSentences(paragraph: string, max: number): string[] {
  const out: string[] = [];
  let piece = '';
  for (const sentence of paragraph.split(/(?<=[.!?])\s+/)) {
    if (piece && piece.length + sentence.length + 1 > max) {
      out.push(piece);
      piece = '';
    }
    piece = piece ? `${piece} ${sentence}` : sentence.slice(0, max);
  }
  if (piece) out.push(piece);
  return out;
}

/** The first sentence of a passage, for a one-line summary; at most `max` characters, cut at a word. */
export function firstSentence(text: string, max = 260): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const sentence = /^(.{20,}?[.!?])(\s|$)/.exec(flat)?.[1] ?? flat;
  if (sentence.length <= max) return sentence;
  const cut = sentence.slice(0, max - 1);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), max * 0.6)).trimEnd()}…`;
}

/** The host of an address without "www.", for showing where a page is from. */
export function siteOf(address: string): string {
  try {
    return new URL(address).hostname.replace(/^www\./i, '');
  } catch {
    return '';
  }
}
