/**
 * People's names in citations. The library keeps each author as one display name in byline order ("Emmy Noether", "Bartel Leendert van der Waerden", "Martin Luther King Jr."), as paper search returns them. BibTeX and RIS write names family first ("van der Waerden, Bartel Leendert"), so names are split here: a family name is the last word with the lowercase particles before it (van, der, de, von), a suffix (Jr., III) is kept apart, and a group's name ("ATLAS Collaboration") is never split.
 */
import { texToUnicode } from './tex';

export interface NameParts {
  given: string;
  family: string;
  suffix: string;
  /** A group or organisation, written whole. */
  literal: boolean;
}

const SUFFIX = /^(jr\.?|sr\.?|ii|iii|iv|v)$/i;
const GROUP =
  /\b(collaboration|consortium|group|team|society|institute|committee|project|organi[sz]ation|association|survey|council|university|laboratory|network|working)\b/i;

/** Splits a display name into given, family, and suffix. "Family, Given" (with a comma) is read that way round. */
export function splitName(display: string): NameParts {
  const name = display.replace(/\s+/g, ' ').trim();
  if (!name) return { given: '', family: '', suffix: '', literal: false };
  if (GROUP.test(name) && name.split(' ').length > 1)
    return { given: '', family: name, suffix: '', literal: true };
  if (name.includes(',')) {
    const parts = name.split(',').map((part) => part.trim());
    if (parts.length >= 3)
      return {
        family: parts[0],
        suffix: parts[1],
        given: parts.slice(2).join(' '),
        literal: false,
      };
    if (SUFFIX.test(parts[1]))
      return { given: '', family: parts[0], suffix: parts[1], literal: false };
    return { family: parts[0], given: parts[1], suffix: '', literal: false };
  }
  const words = name.split(' ');
  let suffix = '';
  if (words.length > 2 && SUFFIX.test(words[words.length - 1]))
    suffix = words.pop()!;
  if (words.length === 1)
    return { given: '', family: words[0], suffix, literal: false };
  let start = words.length - 1;
  // Lowercase particles before the last word belong to the family name; the first word is always a given name.
  while (start > 1 && /^\p{Ll}/u.test(words[start - 1])) start -= 1;
  return {
    given: words.slice(0, start).join(' '),
    family: words.slice(start).join(' '),
    suffix,
    literal: false,
  };
}

/** The family name alone, for sorting and citation keys. */
export function familyName(display: string): string {
  const parts = splitName(display);
  if (parts.literal) return parts.family;
  // The particles do not sort or key: "van der Waerden" sorts and keys under W.
  const words = parts.family.split(' ');
  const main = words.filter((word) => !/^\p{Ll}/u.test(word));
  return (main.length ? main : words).join(' ');
}

/** "Family, Given" as RIS and CSL write it; "Family, Suffix, Given" with a suffix; a group's name whole. */
export function familyFirst(display: string): string {
  const parts = splitName(display);
  if (parts.literal || !parts.given) {
    return parts.suffix ? `${parts.family}, ${parts.suffix}` : parts.family;
  }
  return parts.suffix
    ? `${parts.family}, ${parts.suffix}, ${parts.given}`
    : `${parts.family}, ${parts.given}`;
}

/** Splits text on a separator word at brace depth 0, case aside ("and" between BibTeX names). */
function splitTopLevel(text: string, separator: RegExp): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '{') depth += 1;
    else if (char === '}') depth = Math.max(0, depth - 1);
    else if (
      depth === 0 &&
      /\s/.test(char) &&
      // The separator starts with white space, so it is looked for once, where a run of white space starts: from inside the run it could only match what was already tried.
      (index === 0 || !/\s/.test(text[index - 1]))
    ) {
      const match = separator.exec(text.slice(index));
      if (match && match.index === 0) {
        parts.push(text.slice(start, index));
        index += match[0].length - 1;
        start = index + 1;
      }
    }
  }
  parts.push(text.slice(start));
  return parts.map((part) => part.trim()).filter(Boolean);
}

/** Words at brace depth 0, keeping braced groups whole. */
function wordsOf(text: string): string[] {
  const words: string[] = [];
  let depth = 0;
  let current = '';
  for (const char of text) {
    if (char === '{') depth += 1;
    if (char === '}') depth = Math.max(0, depth - 1);
    if (depth === 0 && /\s/.test(char)) {
      if (current) words.push(current);
      current = '';
    } else current += char;
  }
  if (current) words.push(current);
  return words;
}

/** Whether a BibTeX word starts lowercase, the rule that marks a "von" particle. A braced word counts by its first letter only when it starts with a command (`{\v{s}}`), as BibTeX does. */
function startsLower(word: string): boolean {
  const letters = texToUnicode(
    word.startsWith('{\\') ? word : word.replace(/^\{.*?\}/, 'X'),
  );
  return /^\p{Ll}/u.test(letters);
}

/** One BibTeX name ("Noether, Emmy", "Emmy Noether", "van der Waerden, B. L.", "King, Jr., Martin Luther", "{ATLAS Collaboration}") as a display name in byline order. */
export function bibtexName(raw: string): string | null {
  const text = raw.replace(/\s+/g, ' ').trim();
  if (!text || /^others$/i.test(text)) return null;
  // A name braced whole is a group, written as it is.
  if (/^\{[^{}]*(\{[^{}]*\}[^{}]*)*\}$/.test(text)) {
    return texToUnicode(text) || null;
  }
  const split = splitByComma(text);
  const commaParts = split.length > 1 ? split : null;
  let given = '';
  let family: string;
  let suffix = '';
  if (commaParts) {
    family = commaParts[0];
    if (commaParts.length >= 3) {
      suffix = commaParts[1];
      given = commaParts.slice(2).join(' ');
    } else given = commaParts[1] ?? '';
  } else {
    const words = wordsOf(text);
    if (words.length === 1) family = words[0];
    else {
      // Given names run until the first lowercase word; the last word is always family.
      let cut = words.findIndex(
        (word, index) => index < words.length - 1 && startsLower(word),
      );
      if (cut <= 0) cut = words.length - 1;
      given = words.slice(0, cut).join(' ');
      family = words.slice(cut).join(' ');
    }
  }
  const parts = [texToUnicode(given), texToUnicode(family)].filter(Boolean);
  if (!parts.length) return null;
  const name = parts.join(' ');
  return suffix ? `${name} ${texToUnicode(suffix)}` : name;
}

function splitByComma(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const char of text) {
    if (char === '{') depth += 1;
    if (char === '}') depth = Math.max(0, depth - 1);
    if (char === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
    } else current += char;
  }
  parts.push(current.trim());
  return parts;
}

/** A BibTeX author or editor field as display names; "and others" is dropped. */
export function bibtexNames(field: string | null | undefined): string[] {
  if (!field) return [];
  return splitTopLevel(field, /^\s+and\s+/i)
    .map(bibtexName)
    .filter((name): name is string => Boolean(name));
}

/** One RIS or CSL name, "Family, Given" or "Family, Given, Suffix" or a single word, as a display name. */
export function familyFirstToDisplay(raw: string): string | null {
  const text = raw.replace(/\s+/g, ' ').trim();
  if (!text) return null;
  const parts = text.split(',').map((part) => part.trim());
  if (parts.length === 1) return parts[0];
  const [family, second, third] = parts;
  // RIS writes "Family, Given, Suffix".
  if (third) return [second, family, third].filter(Boolean).join(' ');
  if (SUFFIX.test(second)) return `${family} ${second}`;
  return second ? `${second} ${family}` : family;
}

/** A name for BibTeX: "Family, Given", or "Family, Suffix, Given", or a group's name braced so BibTeX takes it whole. */
export function bibtexNameOf(
  display: string,
  escape: (text: string) => string,
): string {
  const parts = splitName(display);
  if (parts.literal) return `{${escape(parts.family)}}`;
  const family = escape(parts.family);
  const given = escape(parts.given);
  // A family name of several words without a lowercase particle ("Garcia Lopez") is braced so it is not read as given names.
  const words = parts.family.split(' ');
  const braced =
    words.length > 1 &&
    !words.slice(0, -1).some((word) => /^\p{Ll}/u.test(word))
      ? `{${family}}`
      : family;
  if (!parts.given) return braced;
  return parts.suffix
    ? `${braced}, ${escape(parts.suffix)}, ${given}`
    : `${braced}, ${given}`;
}
