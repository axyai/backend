/**
 * What a linked file is and how its text is cut, without the framework: which files are read (PDF, Markdown, LaTeX, plain text, and code, told by the name) and why any other is not, the path filter of a repository link, how bytes become text (UTF-8, nothing binary), and how text is cut into passages that keep their line numbers, so a citation names lines and the viewer opens on them.
 */

export type FileKind = 'pdf' | 'markdown' | 'latex' | 'text' | 'code';

/** A text file larger than this is not read: nobody cites a megabyte of generated output. */
export const TEXT_MAX_BYTES = 1024 * 1024;

const MARKDOWN = new Set(['md', 'markdown', 'mdx', 'rmd', 'qmd']);
const LATEX = new Set([
  'tex',
  'ltx',
  'sty',
  'cls',
  'bib',
  'bst',
  'tikz',
  'dtx',
  'bbl',
]);
const TEXT = new Set(['txt', 'rst', 'org', 'adoc', 'csv', 'tsv']);
/** Code by extension, with the language the viewer colors it as. */
const CODE: Record<string, string> = {
  py: 'python',
  sage: 'python',
  lean: 'lean',
  v: 'coq',
  agda: 'agda',
  hs: 'haskell',
  ml: 'ocaml',
  jl: 'julia',
  r: 'r',
  m: 'matlab',
  wl: 'mathematica',
  gp: 'gp',
  mac: 'maxima',
  c: 'c',
  h: 'c',
  cc: 'cpp',
  cpp: 'cpp',
  hpp: 'cpp',
  rs: 'rust',
  go: 'go',
  java: 'java',
  kt: 'kotlin',
  js: 'javascript',
  mjs: 'javascript',
  jsx: 'jsx',
  ts: 'typescript',
  tsx: 'tsx',
  sh: 'bash',
  bash: 'bash',
  f90: 'fortran',
  sql: 'sql',
  json: 'json',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'toml',
  xml: 'xml',
  html: 'html',
  css: 'css',
};
/** Files read as code by their whole name. */
const CODE_NAMES: Record<string, string> = {
  makefile: 'makefile',
  dockerfile: 'docker',
  latexmkrc: 'perl',
  '.latexmkrc': 'perl',
  '.gitignore': 'text',
};

export interface Classified {
  kind: FileKind | null;
  language: string | null;
  /** Why it is not read, in a few words; null when it is. */
  reason: string | null;
}

const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);

/** What a file is, from its name alone. */
export function classifyPath(path: string): Classified {
  const name = nameOf(path).toLowerCase();
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot + 1) : '';
  if (ext === 'pdf') return { kind: 'pdf', language: null, reason: null };
  if (MARKDOWN.has(ext))
    return { kind: 'markdown', language: 'markdown', reason: null };
  if (LATEX.has(ext)) return { kind: 'latex', language: 'latex', reason: null };
  if (TEXT.has(ext)) return { kind: 'text', language: null, reason: null };
  if (CODE[ext]) return { kind: 'code', language: CODE[ext], reason: null };
  if (CODE_NAMES[name])
    return { kind: 'code', language: CODE_NAMES[name], reason: null };
  if (name === 'readme' || name === 'license' || name === 'notes')
    return { kind: 'text', language: null, reason: null };
  return { kind: null, language: null, reason: 'Not a kind Axya reads' };
}

/** The one line the pickers show about what is read. */
export const READS_LINE =
  'Reads PDF, Markdown, LaTeX, text, and code. Images and other files are skipped.';

/* ---------- The path filter ---------- */

/** One pattern as a regular expression over a whole path: `*` is anything but a slash, `**` anything, `?` one character; a pattern without a slash matches a name at any depth (`*.tex`), and one ending in a slash matches everything under that folder. */
function patternRegex(pattern: string): RegExp {
  let glob = pattern.replace(/^\.?\//, '');
  if (glob.endsWith('/')) glob += '**';
  const anyDepth = !glob.includes('/');
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        out += '.*';
        i++;
        if (glob[i + 1] === '/') i++;
      } else out += '[^/]*';
    } else if (ch === '?') out += '[^/]';
    else out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${anyDepth ? '(?:.*/)?' : ''}${out}$`, 'i');
}

/** The patterns a filter holds: separated by commas or line breaks, at most 20, each at most 200 characters. */
export function parsePaths(filter: string | null | undefined): string[] {
  return (filter ?? '')
    .split(/[,\n]/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && part.length <= 200)
    .slice(0, 20);
}

/** Whether a path passes the filter: any pattern matches, or there is no pattern. */
export function pathMatcher(
  filter: string | null | undefined,
): (path: string) => boolean {
  const patterns = parsePaths(filter).map(patternRegex);
  if (patterns.length === 0) return () => true;
  return (path) => patterns.some((pattern) => pattern.test(path));
}

/* ---------- Bytes to text ---------- */

/** The file's text, or null when it is not text: it holds a NUL byte or does not decode as UTF-8. A byte order mark is dropped and line ends become `\n`, so line numbers mean the same everywhere. */
export function decodeText(bytes: Buffer): string | null {
  if (bytes.includes(0)) return null;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).replace(
      /\r\n?/g,
      '\n',
    );
  } catch {
    return null;
  }
}

/* ---------- Passages with line numbers ---------- */

export interface LinePassage {
  index: number;
  /** From 1, both included. */
  lineStart: number;
  lineEnd: number;
  text: string;
  words: number;
}

/** A passage aims for about this many words, closes at a blank line once it has the least, and never runs past the most or past this many lines. */
export const LINES_MIN_WORDS = 120;
export const LINES_TARGET_WORDS = 200;
export const LINES_MAX_WORDS = 280;
export const LINES_MAX_LINES = 80;

const countWords = (text: string) => (text.match(/\S+/g) ?? []).length;

/** Where a new part of a document starts, so a passage closes before it: a Markdown heading, or a LaTeX sectioning command or the start of a theorem-like environment. */
const STARTS_PART =
  /^\s*(#{1,6}\s|\\(part|chapter|section|subsection|subsubsection|paragraph)\*?\{|\\begin\{(theorem|lemma|proposition|corollary|definition|proof|example|remark)\})/;

/**
 * Cuts a file's text into passages by whole lines, each with the lines it covers: about 120 to 280 words and at most 80 lines, closing at a blank line or before a heading where it can, so a passage is a paragraph, a section's opening, a proof, or a function rather than an arbitrary window. Blank lines at either end of a passage are left out of it. An empty file has no passages.
 */
export function chunkLines(text: string): LinePassage[] {
  const lines = text.split('\n');
  const out: LinePassage[] = [];
  let start = 0;
  let words = 0;
  const close = (endExclusive: number) => {
    let from = start;
    let to = endExclusive;
    while (from < to && !lines[from].trim()) from++;
    while (to > from && !lines[to - 1].trim()) to--;
    if (to > from) {
      const body = lines.slice(from, to).join('\n');
      out.push({
        index: out.length,
        lineStart: from + 1,
        lineEnd: to,
        text: body,
        words: countWords(body),
      });
    }
    start = endExclusive;
    words = 0;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineWords = countWords(line);
    const count = i - start;
    if (
      count > 0 &&
      (words + lineWords > LINES_MAX_WORDS ||
        count >= LINES_MAX_LINES ||
        (words >= LINES_MIN_WORDS && STARTS_PART.test(line)))
    )
      close(i);
    words += lineWords;
    const blank = !line.trim();
    if (
      (blank && words >= LINES_MIN_WORDS) ||
      (words >= LINES_TARGET_WORDS && /[.;:!?}]\s*$/.test(line))
    )
      close(i + 1);
  }
  close(lines.length);
  return out;
}

/** What a link's files are called together, for its title when the person chose files one by one. */
export function filesTitle(names: string[]): string {
  if (names.length === 0) return 'No files';
  if (names.length === 1) return names[0];
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names[0]} and ${names.length - 1} more`;
}
