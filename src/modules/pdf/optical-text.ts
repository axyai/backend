/**
 * A scanned page's words as they are stored. The extraction service reads a page's picture and answers Markdown with the mathematics as TeX between `\(` and `\)` or `\[` and `\]`; the rest of Axya writes inline TeX between dollar signs (the reader, the chat, and retrieval all read it that way), so the delimiters are changed here and the TeX itself is left exactly as it was read. A figure's place holder becomes its caption, and the control characters Postgres refuses are dropped, as for a PDF's own text (pdf-text.ts).
 */

/** The pages asked for in one request to the extraction service: few enough that one request ends well inside its time limit, and that a failure loses little. */
export const PAGES_A_REQUEST = 4;

const FIGURE = /!\[([^\]]*)\]\((?:page\d+_\d+_\d+_\d+_\d+\.png|data:[^)]*)\)/g;

/** One page's text, ready to store. */
export function opticalText(markdown: string): string {
  return (
    markdown
      // eslint-disable-next-line no-control-regex -- removing these characters is the point: Postgres refuses NUL in text.
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
      .replace(/\r\n?/g, '\n')
      .replace(
        /\\\[([\s\S]*?)\\\]/g,
        (_all, tex: string) => `$$${tex.trim()}$$`,
      )
      .replace(/\\\(([\s\S]*?)\\\)/g, (_all, tex: string) => `$${tex.trim()}$`)
      .replace(FIGURE, (_all, alt: string) =>
        alt.trim() ? `Figure: ${alt.trim()}` : '',
      )
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  );
}

/** How many letters and digits some pages hold, to tell a scan that was read from one nothing could be read from. */
export function lettersIn(pages: Array<{ text: string }>): number {
  return pages.reduce(
    (sum, page) => sum + (page.text.match(/[\p{L}\p{N}]/gu)?.length ?? 0),
    0,
  );
}

/** The pages still to read, as runs of consecutive pages of at most `size`: what each request asks for. `stored` is the pages already kept. */
export function pageRuns(
  total: number,
  stored: Iterable<number>,
  size = PAGES_A_REQUEST,
): Array<{ first: number; last: number }> {
  const have = new Set(stored);
  const runs: Array<{ first: number; last: number }> = [];
  for (let page = 1; page <= total; page++) {
    if (have.has(page)) continue;
    const run = runs[runs.length - 1];
    if (run && run.last === page - 1 && run.last - run.first + 1 < size)
      run.last = page;
    else runs.push({ first: page, last: page });
  }
  return runs;
}
