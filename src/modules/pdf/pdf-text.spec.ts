import { readFileSync } from 'fs';
import { join } from 'path';
import { deflateSync } from 'zlib';
import { documentInfo, PdfTextError, readPdfText } from './pdf-text';

const fixture = (name: string) =>
  readFileSync(join(__dirname, 'fixtures', name));

describe('reading a PDF’s text on the server', () => {
  it('reads a real PDF page by page, in a process of its own', async () => {
    const text = await readPdfText(fixture('two-pages.pdf'));
    expect(text.totalPages).toBe(2);
    expect(text.pages.map((p) => p.page)).toEqual([1, 2]);
    expect(text.pages[0].text).toContain('Emmy Noether proved in 1918');
    expect(text.pages[0].text).toContain('conservation of angular momentum.');
    expect(text.pages[1].text).toContain('Euler-Lagrange equations');
    expect(text.pages[1].text).not.toContain('Emmy Noether');
  }, 30_000);

  it('fails a PDF with no text layer with a sentence that says so', async () => {
    await expect(
      readPdfText(fixture('no-text-layer.pdf')),
    ).rejects.toMatchObject({
      code: 'no_text_layer',
      message: expect.stringContaining(
        'no text layer: it looks like a scan',
      ) as string,
    });
  }, 30_000);

  it('fails a damaged file without throwing anything but a PdfTextError', async () => {
    const error = await readPdfText(fixture('damaged.pdf')).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(PdfTextError);
    expect((error as PdfTextError).message).toMatch(
      /damaged|could not be read/,
    );
  }, 30_000);

  it('refuses a file that is not a PDF before starting a reader', async () => {
    await expect(
      readPdfText(Buffer.from('hello, this is plain text')),
    ).rejects.toMatchObject({ code: 'invalid' });
  });

  it('refuses a PDF longer than the page cap, naming its length', async () => {
    await expect(
      readPdfText(fixture('two-pages.pdf'), { maxPages: 1 }),
    ).rejects.toMatchObject({
      code: 'too_many_pages',
      message: 'This PDF has 2 pages; Axya reads PDFs of up to 1 pages.',
    });
  }, 30_000);

  it('refuses a file over the size cap without reading it', async () => {
    const big = Buffer.alloc(2048);
    big.write('%PDF-1.4');
    await expect(readPdfText(big, { maxBytes: 1024 })).rejects.toMatchObject({
      code: 'too_large',
    });
  });

  it('reads only the first pages of a longer PDF when asked for a partial read', async () => {
    const text = await readPdfText(fixture('two-pages.pdf'), {
      maxPages: 1,
      partial: true,
    });
    expect(text).toMatchObject({ totalPages: 2, truncated: true });
    expect(text.pages.map((p) => p.page)).toEqual([1]);
  }, 30_000);

  it('gives up on a read that takes too long', async () => {
    await expect(
      readPdfText(fixture('two-pages.pdf'), { timeoutMs: 1 }),
    ).rejects.toMatchObject({ code: 'timeout' });
  }, 30_000);

  it('stops a file whose page inflates far past its size, and the server keeps its memory', async () => {
    // One page whose content stream is a few hundred kilobytes that inflate to 400 MB of spaces: pdf.js holds what it inflates outside the JavaScript heap.
    const inflated = 400 * 1024 * 1024;
    const stream = deflateSync(Buffer.alloc(inflated, 0x20), { level: 9 });
    const objects = [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R >>',
    ];
    const parts: Buffer[] = [Buffer.from('%PDF-1.4\n')];
    const offsets: number[] = [];
    let length = parts[0].length;
    const push = (part: Buffer) => {
      parts.push(part);
      length += part.length;
    };
    objects.forEach((body, index) => {
      offsets.push(length);
      push(Buffer.from(`${index + 1} 0 obj\n${body}\nendobj\n`));
    });
    offsets.push(length);
    push(
      Buffer.from(
        `4 0 obj\n<< /Filter /FlateDecode /Length ${stream.length} >>\nstream\n`,
      ),
    );
    push(stream);
    push(Buffer.from('\nendstream\nendobj\n'));
    const table = length;
    push(
      Buffer.from(
        `xref\n0 5\n0000000000 65535 f \n${offsets.map((at) => `${String(at).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${table}\n%%EOF\n`,
      ),
    );
    const pdf = Buffer.concat(parts);
    expect(pdf.length).toBeLessThan(2 * 1024 * 1024);

    const before = process.memoryUsage().rss;
    await expect(
      readPdfText(pdf, { memoryBytes: 200 * 1024 * 1024 }),
    ).rejects.toMatchObject({
      code: 'failed',
      message:
        'Reading this PDF needed more memory than Axya gives one file, so it was stopped. It may be damaged.',
    });
    expect(process.memoryUsage().rss - before).toBeLessThan(100 * 1024 * 1024);
  }, 60_000);

  it('reads the title and authors the file names itself', async () => {
    // The two-page fixture with an incremental update that gives it an Info dictionary, as a word processor or LaTeX's hyperref writes one.
    const base = fixture('two-pages.pdf').toString('latin1');
    const size = Number(/\/Size (\d+)/.exec(base)![1]);
    const previous = Number(/startxref\n(\d+)/.exec(base)![1]);
    let body = base;
    const at = Buffer.byteLength(body, 'latin1');
    body += `${size} 0 obj\n<< /Title (Noether's theorem on conserved quantities) /Author (Emmy Noether; Felix Klein) >>\nendobj\n`;
    const xref = Buffer.byteLength(body, 'latin1');
    body += `xref\n${size} 1\n${String(at).padStart(10, '0')} 00000 n \ntrailer\n<< /Size ${size + 1} /Root 1 0 R /Info ${size} 0 R /Prev ${previous} >>\nstartxref\n${xref}\n%%EOF\n`;
    const text = await readPdfText(Buffer.from(body, 'latin1'));
    expect(text.document).toEqual({
      title: "Noether's theorem on conserved quantities",
      authors: ['Emmy Noether', 'Felix Klein'],
    });
    const plain = await readPdfText(fixture('two-pages.pdf'));
    expect(plain.document).toBeUndefined();
  }, 30_000);

  it('leaves out the placeholder titles programs write for every file', () => {
    expect(
      documentInfo({ title: 'Microsoft Word - draft.docx', author: 'Gauss' }),
    ).toEqual({ title: null, authors: ['Gauss'] });
    expect(documentInfo({ title: 'main.tex' }).title).toBeNull();
    expect(documentInfo({ title: 'Untitled' }).title).toBeNull();
    expect(
      documentInfo({
        title: 'Idealtheorie in Ringbereichen',
        author: 'E. Noether and B. L. van der Waerden',
      }),
    ).toEqual({
      title: 'Idealtheorie in Ringbereichen',
      authors: ['E. Noether', 'B. L. van der Waerden'],
    });
    expect(
      documentInfo({
        title: 'Moderne Algebra',
        creators: ['B. L. van der Waerden'],
      }).authors,
    ).toEqual(['B. L. van der Waerden']);
  });
});
