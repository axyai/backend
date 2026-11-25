/**
 * Reading a PDF's text on the server, page by page, with pdf-parse (pdf.js underneath) in a process of its own, so a large or broken file never blocks the server's event loop and never takes its memory. pdf.js keeps the streams it inflates in buffers outside the JavaScript heap, where a worker thread's heap limit does not reach and a few kilobytes can inflate to gigabytes; in a child process such a file ends the child alone. The child has a heap limit, puts itself first in line for the system's out-of-memory killer, and is ended when it holds more than TEXT_MEMORY_BYTES or runs past the time limit. No network service is called. Errors come back as plain sentences for the person.
 */
import { spawn } from 'child_process';
import { readFileSync } from 'fs';
import { HARD_LIMITS, sizeInWords } from '../../common/plan-limits';

/** The largest PDF read for anyone, the same as the largest upload (200 MB); each plan's own limit is applied by the reading service. */
export const MAX_TEXT_BYTES = HARD_LIMITS.upload_bytes;
/** The most pages read for anyone (20,000); a longer PDF fails with a sentence that says so, or with `partial` has its first pages read. */
export const MAX_TEXT_PAGES = HARD_LIMITS.upload_pages;
/** The most text kept from one PDF, in characters: about 3,000 a page at the page ceiling. */
export const MAX_TEXT_CHARS = 60_000_000;
/** How long a read may take before it is given up: long enough for the page ceiling. */
export const TEXT_TIMEOUT_MS = 600_000;
/** The most memory the reading process may hold, heap and buffers together; it is ended when it holds more. */
export const TEXT_MEMORY_BYTES = 1024 * 1024 * 1024;
/** The reading process's JavaScript heap limit, in megabytes. */
const TEXT_HEAP_MB = 768;
/** How often the reading process's memory is looked at. */
const MEMORY_WATCH_MS = 100;
/** A PDF with fewer letters or digits than this across its pages, or fewer than this per page on average, has no text layer worth reading (a scan). */
const MIN_TEXT_CHARS = 200;
const MIN_CHARS_PER_PAGE = 20;

export class PdfTextError extends Error {
  constructor(
    message: string,
    readonly code:
      | 'too_large'
      | 'too_many_pages'
      | 'too_much_text'
      | 'no_text_layer'
      | 'password'
      | 'invalid'
      | 'timeout'
      | 'failed',
    /** For `no_text_layer`: how many pages the PDF has, so reading it optically knows how far to go. */
    readonly totalPages?: number,
  ) {
    super(message);
    this.name = 'PdfTextError';
  }
}

export interface PdfText {
  totalPages: number;
  pages: Array<{ page: number; text: string }>;
  /** Only the first `maxPages` pages were read (a `partial` read of a longer PDF). */
  truncated?: boolean;
  /** The title and authors the file names itself (its Info dictionary or XMP metadata), when it names any that look real. */
  document?: PdfDocumentInfo;
}

export interface PdfDocumentInfo {
  title: string | null;
  authors: string[];
}

/** What the worker reads from the file's metadata, unchecked. */
interface RawInfo {
  title?: unknown;
  author?: unknown;
  creators?: unknown;
}

/** Titles that word processors and scanners write for every file, which say nothing about the paper. */
const PLACEHOLDER_TITLE =
  /^(untitled|microsoft word\b.*|document\d*|title|no title|slide \d+|.*\.(docx?|tex|dvi|ps|pdf|indd|rtf))$/i;

const cleanField = (value: unknown, max: number): string | null => {
  if (typeof value !== 'string') return null;
  const text = value
    // eslint-disable-next-line no-control-regex -- the same characters the page text drops.
    .replace(/[\u0000-\u001F\uFFFD]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text && text.length <= max ? text : null;
};

/** The file's own title and authors, cleaned: placeholders a program writes for every file are dropped, an author field is split on semicolons and "and", and anything implausibly long is ignored. */
export function documentInfo(raw: RawInfo | null | undefined): PdfDocumentInfo {
  const title = cleanField(raw?.title, 400);
  const usable =
    title && !PLACEHOLDER_TITLE.test(title) && /\p{L}{3}/u.test(title)
      ? title
      : null;
  const listed = Array.isArray(raw?.creators)
    ? raw.creators.map((name) => cleanField(name, 200))
    : (cleanField(raw?.author, 2000) ?? '')
        .split(/\s*;\s*|\s+and\s+|\s*&\s*/)
        .map((name) => cleanField(name, 200));
  const authors = listed
    .filter((name): name is string => Boolean(name && /\p{L}{2}/u.test(name)))
    .slice(0, 100);
  return { title: usable, authors };
}

/* The reading process: plain CommonJS run from a string, so it needs no file of its own in the build. It is handed pdf-parse's resolved path and the page cap as its arguments, none of the server's environment, and the file's bytes on stdin, reads at most that many pages, and writes back one JSON answer: the pages' text, or the error's name and message. */
const READER_SOURCE = `
try { require('fs').writeFileSync('/proc/self/oom_score_adj', '1000'); } catch {}
const chunks = [];
process.stdin.on('data', (chunk) => chunks.push(chunk));
process.stdin.on('end', async () => {
  const bytes = new Uint8Array(Buffer.concat(chunks));
  chunks.length = 0;
  const [lib, maxPages] = process.argv.slice(1);
  const { PDFParse } = require(lib);
  let parser;
  let answer;
  try {
    parser = new PDFParse({ data: bytes, verbosity: 0 });
    const result = await parser.getText({ first: Number(maxPages), pageJoiner: '' });
    let info = null;
    try {
      const read = await parser.getInfo({ parsePageInfo: false });
      const xmp = (name) => { try { const value = read.metadata && read.metadata.get(name); return value == null ? null : value; } catch { return null; } };
      const dict = read.info || {};
      info = { title: xmp('dc:title') || (typeof dict.Title === 'string' ? dict.Title : null), author: typeof dict.Author === 'string' ? dict.Author : null, creators: xmp('dc:creator') };
    } catch {}
    answer = { ok: true, total: result.total, pages: result.pages.map((p) => ({ page: p.num, text: p.text })), info };
  } catch (error) {
    answer = { ok: false, name: String((error && error.name) || 'Error'), message: String((error && error.message) || error) };
  } finally {
    if (parser) await parser.destroy().catch(() => undefined);
  }
  process.stdout.write(JSON.stringify(answer), () => process.exit(0));
});
`;

/** The memory a process holds (its resident set), from /proc; null where there is no /proc to read. */
function residentBytes(pid: number): number | null {
  try {
    const status = readFileSync(`/proc/${pid}/status`, 'latin1');
    const kb = /^VmRSS:\s+(\d+)\s+kB/m.exec(status);
    return kb ? Number(kb[1]) * 1024 : null;
  } catch {
    return null;
  }
}

type ReaderAnswer =
  | { ok: true; total: number; pages: PdfText['pages']; info?: RawInfo }
  | { ok: false; name: string; message: string };

/** Runs the reading process on the bytes and resolves with its answer, ending it after `timeoutMs` or when it holds more than `memoryBytes`. */
function runReader(
  bytes: Buffer,
  maxPages: number,
  timeoutMs: number,
  memoryBytes: number,
): Promise<ReaderAnswer> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        `--max-old-space-size=${TEXT_HEAP_MB}`,
        '-e',
        READER_SOURCE,
        require.resolve('pdf-parse'),
        String(maxPages),
      ],
      {
        env: {},
        // pdf.js warnings about fonts are not the server's to print.
        stdio: ['pipe', 'pipe', 'ignore'],
      },
    );
    const out: Buffer[] = [];
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(watch);
      if (child.exitCode === null && child.signalCode === null)
        child.kill('SIGKILL');
      fn();
    };
    const timer = setTimeout(
      () =>
        finish(() =>
          reject(
            new PdfTextError(
              'Reading this PDF took too long, so it was stopped. Try again, or upload a smaller file.',
              'timeout',
            ),
          ),
        ),
      timeoutMs,
    );
    const watch = setInterval(() => {
      const held = child.pid ? residentBytes(child.pid) : null;
      if (held !== null && held > memoryBytes)
        finish(() =>
          reject(
            new PdfTextError(
              'Reading this PDF needed more memory than Axya gives one file, so it was stopped. It may be damaged.',
              'failed',
            ),
          ),
        );
    }, MEMORY_WATCH_MS);
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.once('error', (error: Error) => finish(() => reject(error)));
    child.once('close', (code) =>
      finish(() => {
        let answer: ReaderAnswer | null;
        try {
          answer =
            code === 0
              ? (JSON.parse(
                  Buffer.concat(out).toString('utf8'),
                ) as ReaderAnswer)
              : null;
        } catch {
          answer = null;
        }
        if (answer) resolve(answer);
        else
          reject(
            new PdfTextError(
              code === 0
                ? 'Reading this PDF stopped without an answer.'
                : 'Reading this PDF ran out of memory or stopped. It may be damaged, or too large to read.',
              'failed',
            ),
          );
      }),
    );
    // A process that ends before it has read everything closes its stdin; that is answered by 'close' above.
    child.stdin.on('error', () => undefined);
    child.stdin.end(bytes);
  });
}

/** Reads every page's text, or throws a PdfTextError whose message is a sentence for the person. With `partial`, a PDF longer than `maxPages` has its first `maxPages` pages read and comes back `truncated` instead of failing. */
export async function readPdfText(
  bytes: Buffer,
  options: {
    maxPages?: number;
    maxBytes?: number;
    timeoutMs?: number;
    /** The memory the reading process may hold before it is ended; TEXT_MEMORY_BYTES unless a test asks for less. */
    memoryBytes?: number;
    partial?: boolean;
  } = {},
): Promise<PdfText> {
  const maxPages = Math.min(options.maxPages ?? MAX_TEXT_PAGES, MAX_TEXT_PAGES);
  const maxBytes = Math.min(options.maxBytes ?? MAX_TEXT_BYTES, MAX_TEXT_BYTES);
  if (bytes.length > maxBytes)
    throw new PdfTextError(
      `This PDF is larger than ${sizeInWords(maxBytes)}, the most Axya reads.`,
      'too_large',
    );
  if (bytes.subarray(0, 1024).toString('latin1').indexOf('%PDF-') < 0)
    throw new PdfTextError('This file is not a PDF Axya can read.', 'invalid');
  let result: ReaderAnswer;
  try {
    result = await runReader(
      bytes,
      maxPages,
      options.timeoutMs ?? TEXT_TIMEOUT_MS,
      options.memoryBytes ?? TEXT_MEMORY_BYTES,
    );
  } catch (error) {
    if (error instanceof PdfTextError) throw error;
    throw new PdfTextError(
      'This PDF could not be read. It may be damaged.',
      'failed',
    );
  }
  if (!result.ok) {
    if (/password/i.test(result.name) || /password/i.test(result.message))
      throw new PdfTextError(
        'This PDF is protected by a password, so its text cannot be read.',
        'password',
      );
    if (
      /invalidpdf|formaterror/i.test(result.name) ||
      /invalid pdf|bad xref|no pdf header/i.test(result.message)
    )
      throw new PdfTextError(
        'This file is damaged or is not a PDF Axya can read.',
        'invalid',
      );
    throw new PdfTextError(
      'This PDF could not be read. It may be damaged.',
      'failed',
    );
  }
  const truncated = result.total > maxPages;
  if (truncated && !options.partial)
    throw new PdfTextError(
      `This PDF has ${result.total.toLocaleString('en-US')} pages; Axya reads PDFs of up to ${maxPages.toLocaleString('en-US')} pages.`,
      'too_many_pages',
    );
  // Text as pdf.js gives it, with the stray NUL and control characters some PDFs carry removed (Postgres refuses NUL in text).
  const pages = result.pages.map((p) => ({
    page: p.page,
    text: p.text
      // eslint-disable-next-line no-control-regex -- removing these characters is the point: Postgres refuses NUL in text.
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
      .replace(/[ \t]+\n/g, '\n')
      .trim(),
  }));
  const chars = pages.reduce((sum, p) => sum + p.text.length, 0);
  if (chars > MAX_TEXT_CHARS)
    throw new PdfTextError(
      'This PDF has more text than Axya reads from one file.',
      'too_much_text',
    );
  const letters = pages.reduce(
    (sum, p) => sum + (p.text.match(/[\p{L}\p{N}]/gu)?.length ?? 0),
    0,
  );
  if (
    letters < MIN_TEXT_CHARS ||
    letters / Math.max(1, pages.length) < MIN_CHARS_PER_PAGE
  )
    throw new PdfTextError(
      'This PDF has no text layer: it looks like a scan, so its words cannot be searched or quoted.',
      'no_text_layer',
      result.total,
    );
  const document = documentInfo(result.info);
  return {
    totalPages: result.total,
    pages: pages.slice(0, maxPages),
    ...(truncated ? { truncated: true } : {}),
    ...(document.title || document.authors.length ? { document } : {}),
  };
}
