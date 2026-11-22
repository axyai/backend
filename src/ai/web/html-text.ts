/**
 * A web page's readable text, from its HTML, on the server and without a browser: one linear pass over the markup that never runs a script, never loads a stylesheet, image, frame, or any other embedded resource, and never follows a link. It keeps the title, the facts a page states about itself (its site name, its date, a PDF of the paper it describes), and the text of the main content as paragraphs; it drops scripts, styles, templates, forms, navigation, headers, footers, asides, and hidden elements. Written for Axya rather than taken from a package so its every rule is small enough to test; it assumes nothing about the page being well formed.
 */

export interface PageText {
  /** The page's own title: its og:title or citation title when it gives one, else <title>, else its first heading. */
  title: string | null;
  /** The site's own name for itself (og:site_name, application-name); null when it gives none. */
  siteName: string | null;
  /** When the page says it was published or changed, as YYYY-MM-DD; null when it says nothing readable. */
  date: string | null;
  /** A PDF of the work the page describes (citation_pdf_url), when it names one. */
  pdfUrl: string | null;
  /** The readable text, paragraphs separated by a blank line. */
  text: string;
}

/** The most text kept from one page, in characters. */
export const MAX_PAGE_CHARS = 200_000;

/** Elements whose whole content is never text a reader sees. */
const SKIPPED = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'svg',
  'math',
  'iframe',
  'object',
  'embed',
  'canvas',
  'video',
  'audio',
  'select',
  'textarea',
  'button',
  'form',
  'nav',
  'footer',
  'aside',
  'header',
  'head',
  'dialog',
  'picture',
  'map',
]);

/** Roles that mark a part of the page that is not its content. */
const NOT_CONTENT_ROLES = new Set([
  'dialog',
  'alertdialog',
  'navigation',
  'banner',
  'contentinfo',
  'complementary',
  'search',
  'menu',
  'menubar',
]);
/** Class and id words of the boxes pages put around their content: cookie and consent notices, newsletters, pop-ups, share bars. */
const NOT_CONTENT_NAMES =
  /(^|[\s_-])(cookie|cookies|consent|gdpr|newsletter|subscribe|popup|modal|share-bar|social-share|advert|sponsored)([\s_-]|$)/i;

/** Elements that never have content or a closing tag. */
const VOID = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

/** Elements that end a paragraph of text. */
const BLOCK = new Set([
  'p',
  'div',
  'section',
  'article',
  'main',
  'li',
  'ul',
  'ol',
  'dl',
  'dt',
  'dd',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'blockquote',
  'pre',
  'table',
  'tr',
  'td',
  'th',
  'figure',
  'figcaption',
  'br',
  'hr',
  'address',
  'details',
  'summary',
  'caption',
]);

const NAMED: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  copy: '©',
  reg: '®',
  deg: '°',
  times: '×',
  minus: '−',
  middot: '·',
  eacute: 'é',
  egrave: 'è',
  uuml: 'ü',
  ouml: 'ö',
  auml: 'ä',
  szlig: 'ß',
  pi: 'π',
  sum: '∑',
  infin: '∞',
  le: '≤',
  ge: '≥',
  ne: '≠',
  plusmn: '±',
  sup2: '²',
  frac12: '½',
};

/** Character references decoded; one that names no character, or a control or surrogate code point, is left as written. */
export function decodeEntities(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(
    /&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z][a-z0-9]{1,31});?/gi,
    (whole, ref: string) => {
      if (ref[0] === '#') {
        const code =
          ref[1] === 'x' || ref[1] === 'X'
            ? parseInt(ref.slice(2), 16)
            : parseInt(ref.slice(1), 10);
        if (
          !Number.isFinite(code) ||
          code > 0x10ffff ||
          (code >= 0xd800 && code <= 0xdfff) ||
          (code < 32 && code !== 9 && code !== 10 && code !== 13)
        )
          return whole;
        return String.fromCodePoint(code);
      }
      return NAMED[ref.toLowerCase()] ?? whole;
    },
  );
}

/** A tag's attributes, source-cased names, values decoded; a malformed one is skipped. */
export function attributesOf(source: string): Record<string, string> {
  const out: Record<string, string> = {};
  const pattern =
    /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  for (const match of source.matchAll(pattern)) {
    const name = match[1].toLowerCase();
    if (name in out) continue;
    out[name] = decodeEntities(match[2] ?? match[3] ?? match[4] ?? '');
  }
  return out;
}

const space = (text: string) => text.replace(/\s+/g, ' ').trim();

/** A date a page states, as YYYY-MM-DD; null when it is not one. */
export function dayOf(value: string | null | undefined): string | null {
  const text = (value ?? '').trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
  if (iso) {
    const [, y, m, d] = iso;
    const at = Date.UTC(Number(y), Number(m) - 1, Number(d));
    return Number.isFinite(at) && Number(m) >= 1 && Number(m) <= 12
      ? `${y}-${m}-${d}`
      : null;
  }
  const slashed = /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/.exec(text);
  if (slashed)
    return `${slashed[1]}-${slashed[2].padStart(2, '0')}-${slashed[3].padStart(2, '0')}`;
  const year = /^(\d{4})$/.exec(text);
  if (year) return `${year[1]}-01-01`;
  return null;
}

interface Collected {
  title: string;
  heading: string;
  meta: Record<string, string>;
  times: string[];
  /** Paragraphs of the whole body, and of the first <main> or <article>. */
  all: string[];
  main: string[];
}

/** Where the closing tag of a raw-text element starts, searched without regard to case in one pass; the end of the text when there is none. */
function closingAt(source: string, name: string, from: number): number {
  const pattern = new RegExp(`</${name}[\\s>/]`, 'gi');
  pattern.lastIndex = from;
  const match = pattern.exec(source);
  return match ? match.index : source.length;
}

/** Reads the page in one pass. Nothing it reads is ever executed or requested. */
function collect(html: string): Collected {
  const out: Collected = {
    title: '',
    heading: '',
    meta: {},
    times: [],
    all: [],
    main: [],
  };
  const source = html.length > 4_000_000 ? html.slice(0, 4_000_000) : html;
  let at = 0;
  let line = '';
  let mainLine = '';
  /** Open skipped elements, innermost last; text is dropped while any is open. */
  const skipping: string[] = [];
  let mainDepth = 0;
  let mainDone = false;
  let inHeading = false;
  let hidden = 0;
  const hiddenStack: string[] = [];
  const endLine = () => {
    const text = space(line);
    if (text) out.all.push(text);
    line = '';
    const mainText = space(mainLine);
    if (mainText && mainDepth > 0) out.main.push(mainText);
    mainLine = '';
  };
  while (at < source.length) {
    const open = source.indexOf('<', at);
    const chunk = open < 0 ? source.slice(at) : source.slice(at, open);
    if (chunk) {
      const text = decodeEntities(chunk);
      if (!skipping.length && !hidden) {
        line += text;
        if (mainDepth > 0) mainLine += text;
        if (inHeading && !out.heading) out.heading += text;
      }
    }
    if (open < 0) break;
    // A comment, a doctype, or a processing instruction: skipped whole.
    if (source.startsWith('<!--', open)) {
      const end = source.indexOf('-->', open + 4);
      at = end < 0 ? source.length : end + 3;
      continue;
    }
    if (source[open + 1] === '!' || source[open + 1] === '?') {
      const end = source.indexOf('>', open + 2);
      at = end < 0 ? source.length : end + 1;
      continue;
    }
    const close = source[open + 1] === '/';
    const nameMatch = /^[a-zA-Z][a-zA-Z0-9-]*/.exec(
      source.slice(open + (close ? 2 : 1), open + 40),
    );
    if (!nameMatch) {
      // A stray "<" is text.
      if (!skipping.length && !hidden) {
        line += '<';
        if (mainDepth > 0) mainLine += '<';
      }
      at = open + 1;
      continue;
    }
    const name = nameMatch[0].toLowerCase();
    const end = source.indexOf('>', open);
    if (end < 0) break;
    const attrs = close
      ? {}
      : attributesOf(source.slice(open + 1 + name.length, end));
    at = end + 1;

    if (close) {
      if (/^h[1-3]$/.test(name)) inHeading = false;
      if (skipping.length && skipping[skipping.length - 1] === name) {
        skipping.pop();
        continue;
      }
      if (hidden && hiddenStack[hiddenStack.length - 1] === name) {
        hiddenStack.pop();
        hidden -= 1;
        continue;
      }
      if (BLOCK.has(name)) endLine();
      if ((name === 'main' || name === 'article') && mainDepth > 0) {
        mainDepth -= 1;
        if (mainDepth === 0) mainDone = true;
      }
      continue;
    }

    if (name === 'meta') {
      const key = (attrs.property || attrs.name || attrs.itemprop || '')
        .trim()
        .toLowerCase();
      if (key && attrs.content !== undefined && !(key in out.meta))
        out.meta[key] = attrs.content.trim();
      continue;
    }
    if (name === 'time' && attrs.datetime) out.times.push(attrs.datetime);
    if (name === 'title' && !skipping.length && !hidden) {
      // The title's raw text up to </title>, read here so markup inside it is never parsed; it sits inside <head>, which is otherwise skipped.
      const stop = closingAt(source, name, at);
      if (!out.title) out.title = decodeEntities(source.slice(at, stop));
      at = stop;
      continue;
    }
    if (SKIPPED.has(name)) {
      if (name === 'head') continue;
      // Raw-text elements are skipped to their closing tag without reading what is inside, which may hold "<" freely.
      if (name === 'script' || name === 'style' || name === 'textarea') {
        const stop = closingAt(source, name, at);
        const after = source.indexOf('>', stop);
        at = after < 0 ? source.length : after + 1;
        continue;
      }
      if (!VOID.has(name)) skipping.push(name);
      continue;
    }
    if (skipping.length) {
      if (name === skipping[skipping.length - 1] && !VOID.has(name))
        skipping.push(name);
      continue;
    }
    // An element marked hidden is skipped with what is inside it.
    const style = (attrs.style ?? '').replace(/\s+/g, '').toLowerCase();
    if (
      !VOID.has(name) &&
      ('hidden' in attrs ||
        attrs['aria-hidden'] === 'true' ||
        /display:none|visibility:hidden/.test(style) ||
        NOT_CONTENT_ROLES.has((attrs.role ?? '').toLowerCase()) ||
        NOT_CONTENT_NAMES.test(`${attrs.class ?? ''} ${attrs.id ?? ''}`))
    ) {
      hidden += 1;
      hiddenStack.push(name);
      continue;
    }
    if (hidden) {
      if (name === hiddenStack[hiddenStack.length - 1] && !VOID.has(name)) {
        hidden += 1;
        hiddenStack.push(name);
      }
      continue;
    }
    if (/^h[1-3]$/.test(name)) inHeading = !out.heading;
    if ((name === 'main' || name === 'article') && !mainDone) {
      if (mainDepth === 0) endLine();
      mainDepth += 1;
    }
    if (BLOCK.has(name)) endLine();
    else if (name === 'td' || name === 'th') line += ' ';
  }
  endLine();
  return out;
}

/** The readable text and facts of a page. `html` may be anything a server sent: broken, huge, or hostile. */
export function htmlToText(html: string): PageText {
  const read = collect(html);
  const meta = read.meta;
  const mainChars = read.main.join(' ').length;
  // The main content when the page marks one that holds a fair share of the text; otherwise everything outside the skipped parts.
  const allChars = read.all.join(' ').length;
  const paragraphs =
    mainChars >= 200 || (mainChars > 0 && mainChars >= allChars * 0.3)
      ? read.main
      : read.all;
  const kept: string[] = [];
  let used = 0;
  for (const paragraph of paragraphs) {
    if (used + paragraph.length > MAX_PAGE_CHARS) break;
    kept.push(paragraph);
    used += paragraph.length + 2;
  }
  const title =
    space(meta['citation_title'] ?? '') ||
    space(meta['og:title'] ?? '') ||
    space(read.title) ||
    space(read.heading) ||
    null;
  const date =
    dayOf(meta['citation_publication_date']) ??
    dayOf(meta['article:published_time']) ??
    dayOf(meta['citation_date']) ??
    dayOf(meta['dc.date']) ??
    dayOf(meta['date']) ??
    dayOf(meta['datepublished']) ??
    dayOf(meta['article:modified_time']) ??
    dayOf(read.times[0]) ??
    null;
  const pdf = (meta['citation_pdf_url'] ?? '').trim();
  return {
    title: title ? title.slice(0, 300) : null,
    siteName:
      space(meta['og:site_name'] ?? meta['application-name'] ?? '').slice(
        0,
        120,
      ) || null,
    date,
    pdfUrl: /^https:\/\//i.test(pdf) ? pdf : null,
    text: kept.join('\n\n'),
  };
}
