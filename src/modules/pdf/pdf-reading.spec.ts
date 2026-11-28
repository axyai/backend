import { readFileSync } from 'fs';
import { join } from 'path';
import { ConfigService } from '@nestjs/config';
import { NotFoundException } from '@nestjs/common';
import { PDFController } from './pdf.controller';
import { PDFService } from './pdf.service';
import { PdfReadingService } from './pdf-reading.service';
import type { StorageService } from '../storage/storage.service';
import { CreateHighlightDto } from './dto/create-highlight.dto';
import type { LiveEvents } from '../../yjs/live-events.service';
import {
  firstArg,
  ids,
  pipeErrors,
  world,
} from '../../common/access/fake-prisma.testing-spec';

const fixture = (name: string) =>
  readFileSync(join(__dirname, 'fixtures', name));

function setup(file = 'two-pages.pdf', live?: LiveEvents) {
  const w = world();
  const storage = {
    downloadFile: jest.fn().mockResolvedValue(fixture(file)),
    generatePresignedViewUrl: jest
      .fn()
      .mockResolvedValue('https://signed.example'),
    publicUrl: (key: string) => `https://bucket.example/${key}`,
    isIssuedPdfKey: () => true,
  } as unknown as StorageService & { downloadFile: jest.Mock };
  // The stand-in has no transactions; one runs its work straight on the stand-in.
  const db = new Proxy(w.prisma, {
    get: (target, key) =>
      key === '$transaction'
        ? (fn: (t: unknown) => Promise<unknown>) => fn(w.prisma)
        : (target as unknown as Record<string | symbol, unknown>)[key],
  });
  w.mocks.pDF.findUnique.mockImplementation((args: { where: { id: string } }) =>
    Promise.resolve(
      args.where.id === ids.pdf
        ? {
            id: ids.pdf,
            chat_id: ids.chat,
            uploaded_by: ids.owner,
            s3_key: 'k',
            file_size: 1000,
            text_status: 'pending',
          }
        : args.where.id === ids.otherPdf
          ? {
              id: ids.otherPdf,
              chat_id: ids.otherChat,
              uploaded_by: ids.stranger,
              s3_key: 'k2',
              file_size: 1000,
            }
          : null,
    ),
  );
  w.mocks.pDF.updateMany.mockResolvedValue({ count: 1 });
  w.mocks.pDF.update.mockResolvedValue({});
  w.mocks.pdfChunk.deleteMany.mockResolvedValue({ count: 0 });
  w.mocks.pdfPage.deleteMany.mockResolvedValue({ count: 0 });
  w.mocks.pdfPage.createMany.mockResolvedValue({ count: 2 });
  w.mocks.pdfChunk.createMany.mockResolvedValue({ count: 2 });
  const reading = new PdfReadingService(db, storage, undefined, live);
  const service = new PDFService(
    w.prisma,
    storage,
    new ConfigService({}),
    reading,
  );
  const controller = new PDFController(service, w.prisma);
  return { w, storage, reading, service, controller };
}

describe('reading a recorded PDF in the background', () => {
  it('reads its pages, stores them with their passages, and marks it ready', async () => {
    const t = setup();
    t.reading.schedule(ids.pdf);
    await t.reading.settled(ids.pdf);
    const pages = firstArg<{
      data: Array<{ pdf_id: string; page_number: number; text: string }>;
    }>(t.w.mocks.pdfPage.createMany).data;
    expect(pages.map((p) => p.page_number)).toEqual([1, 2]);
    expect(pages[0].text).toContain('Emmy Noether proved in 1918');
    const chunks = firstArg<{
      data: Array<{
        page_number: number;
        start: number;
        end: number;
        text: string;
        chunk_index: number;
      }>;
    }>(t.w.mocks.pdfChunk.createMany).data;
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    for (const c of chunks)
      expect(
        pages
          .find((p) => p.page_number === c.page_number)!
          .text.slice(c.start, c.end),
      ).toBe(c.text);
    expect(t.w.mocks.pDF.update).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          text_status: 'ready',
          total_pages: 2,
          text_error: null,
        }),
      }),
    );
  }, 30_000);

  it('marks a scan failed with its sentence', async () => {
    const t = setup('no-text-layer.pdf');
    t.reading.schedule(ids.pdf);
    await t.reading.settled(ids.pdf);
    expect(t.w.mocks.pDF.update).toHaveBeenLastCalledWith({
      where: { id: ids.pdf },
      data: {
        text_status: 'failed',
        text_error: expect.stringContaining(
          'no text layer: it looks like a scan',
        ),
      },
    });
    expect(t.w.mocks.pdfPage.createMany).not.toHaveBeenCalled();
  }, 30_000);

  it('tells everyone in the chat when the paper is read, or why it could not be', async () => {
    const paper = jest.fn();
    const ready = setup('two-pages.pdf', { paper } as unknown as LiveEvents);
    ready.reading.schedule(ids.pdf);
    await ready.reading.settled(ids.pdf);
    expect(paper).toHaveBeenCalledWith(ids.chat, ids.pdf, 'ready', null, {
      text_status: 'ready',
      total_pages: 2,
      text_notice: null,
    });
    paper.mockClear();
    const scan = setup('no-text-layer.pdf', { paper } as unknown as LiveEvents);
    scan.reading.schedule(ids.pdf);
    await scan.reading.settled(ids.pdf);
    expect(paper).toHaveBeenCalledWith(
      ids.chat,
      ids.pdf,
      'read-failed',
      null,
      expect.objectContaining({
        text_status: 'failed',
        text_error: expect.stringContaining(
          'no text layer: it looks like a scan',
        ) as string,
      }),
    );
  }, 30_000);

  it('marks it failed when the stored file cannot be opened', async () => {
    const t = setup();
    t.storage.downloadFile.mockRejectedValue(new Error('bucket down'));
    t.reading.schedule(ids.pdf);
    await t.reading.settled(ids.pdf);
    expect(t.w.mocks.pDF.update).toHaveBeenLastCalledWith({
      where: { id: ids.pdf },
      data: {
        text_status: 'failed',
        text_error:
          'The stored file could not be opened. Try again in a moment.',
      },
    });
  });

  it('reads nothing when another read holds the PDF', async () => {
    const t = setup();
    t.w.mocks.pDF.updateMany.mockResolvedValue({ count: 0 });
    t.reading.schedule(ids.pdf);
    await t.reading.settled(ids.pdf);
    expect(t.storage.downloadFile).not.toHaveBeenCalled();
  });

  it('claims only a pending read that never started or was lost, unless forced', async () => {
    const t = setup();
    t.reading.schedule(ids.pdf);
    await t.reading.settled(ids.pdf);
    const where = firstArg<{ where: { OR: Array<Record<string, unknown>> } }>(
      t.w.mocks.pDF.updateMany,
    ).where;
    expect(where.OR).toEqual([
      { text_status: 'pending', text_started_at: null },
      { text_status: 'pending', text_started_at: { lt: expect.any(Date) } },
    ]);
  });

  it('starts a lost read again when the PDF is listed, and leaves one that is running', () => {
    const t = setup();
    const schedule = jest
      .spyOn(t.reading, 'schedule')
      .mockImplementation(() => undefined);
    t.reading.resumeIfLost([
      { id: 'never', text_status: 'pending', text_started_at: null },
      {
        id: 'lost',
        text_status: 'pending',
        text_started_at: new Date(Date.now() - 60 * 60_000),
      },
      { id: 'running', text_status: 'pending', text_started_at: new Date() },
      { id: 'ready', text_status: 'ready', text_started_at: null },
    ]);
    expect(schedule.mock.calls.map((c) => c[0])).toEqual(['never', 'lost']);
  });

  it('starts reading when a PDF is recorded, without waiting for it', async () => {
    const t = setup();
    const schedule = jest
      .spyOn(t.reading, 'schedule')
      .mockImplementation(() => undefined);
    t.w.mocks.pDF.create.mockResolvedValue({ id: 'new-pdf' });
    await t.service.createPDF({
      chatId: ids.chat,
      fileName: 'a.pdf',
      fileSize: 10,
      s3Key: 'k',
      sourceType: 'arxiv',
      uploadedBy: ids.owner,
    });
    expect(schedule).toHaveBeenCalledWith('new-pdf', { bytes: undefined });
  });
});

describe('the reading routes', () => {
  it('answer 404 to someone outside the PDF’s chat', async () => {
    const t = setup();
    await expect(
      t.controller.getTextState(ids.stranger, ids.pdf),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      t.controller.getPageText(ids.stranger, ids.pdf, 1),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      t.controller.retryText(ids.stranger, ids.pdf),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(t.w.mocks.pdfPage.findUnique).not.toHaveBeenCalled();
  });

  it('give a page’s text, and 404 for a page that has none', async () => {
    const t = setup();
    t.w.mocks.pdfPage.findUnique.mockResolvedValueOnce({
      page_number: 2,
      text: 'Page two.',
    });
    expect(await t.controller.getPageText(ids.participant, ids.pdf, 2)).toEqual(
      { pdf_id: ids.pdf, page: 2, text: 'Page two.' },
    );
    await expect(
      t.controller.getPageText(ids.participant, ids.pdf, 9),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('start a forced read on Retry', async () => {
    const t = setup();
    const schedule = jest
      .spyOn(t.reading, 'schedule')
      .mockImplementation(() => undefined);
    await t.controller.retryText(ids.participant, ids.pdf);
    expect(schedule).toHaveBeenCalledWith(ids.pdf, { force: true });
  });
});

describe('highlights as the reader stores them', () => {
  it('takes rectangles as page percentages and works out the bounding box', async () => {
    const t = setup();
    t.w.mocks.pDFHighlight.create.mockImplementation(
      (args: { data: Record<string, unknown> }) =>
        Promise.resolve({
          id: 'h',
          ...args.data,
          creator: {
            id: ids.participant,
            username: 'p',
            full_name: 'P',
            avatar_url: null,
          },
        }),
    );
    const made = await t.controller.createHighlight(ids.participant, {
      pdfId: ids.pdf,
      pageNumber: 3,
      textContent: 'A passage',
      rects: [
        { x: 10, y: 20, width: 30, height: 2 },
        { x: 8, y: 23, width: 50, height: 2 },
      ],
      color: 'green',
    });
    const data = firstArg<{ data: Record<string, unknown> }>(
      t.w.mocks.pDFHighlight.create,
    ).data;
    expect(data.bounding_box).toEqual({ x: 8, y: 20, width: 50, height: 5 });
    expect(data.color).toBe('green');
    expect(made.rects).toHaveLength(2);
    expect(made.author).toMatchObject({ id: ids.participant });
  });

  it('accepts the six named colors and hex, and refuses anything else in a sentence', async () => {
    const base = {
      pdfId: ids.pdf,
      pageNumber: 1,
      textContent: 'x',
      rects: [{ x: 1, y: 1, width: 1, height: 1 }],
    };
    for (const color of [
      'yellow',
      'green',
      'blue',
      'red',
      'purple',
      'orange',
      '#abcdef',
    ])
      expect(await pipeErrors(CreateHighlightDto, { ...base, color })).toEqual(
        [],
      );
    expect(
      await pipeErrors(CreateHighlightDto, { ...base, color: 'teal' }),
    ).toEqual([
      'The color must be yellow, green, blue, red, purple, orange, or a hex color such as #fbbf24.',
    ]);
    expect(
      await pipeErrors(CreateHighlightDto, {
        ...base,
        rects: [{ x: 1, y: 1, width: 1, height: 500 }],
      }),
    ).toHaveLength(1);
    expect(
      await pipeErrors(CreateHighlightDto, {
        pdfId: ids.pdf,
        pageNumber: 1,
        textContent: 'x',
      }),
    ).toHaveLength(1);
  });

  it('stamps an edit of a comment, and turns an emptied comment back into a highlight', async () => {
    const t = setup();
    t.w.mocks.pDFHighlight.findUnique.mockResolvedValue({
      id: ids.highlight,
      created_by: ids.participant,
      note: 'Old note',
      pdf_id: ids.pdf,
      pdf: { chat_id: ids.chat },
    });
    t.w.mocks.pDFHighlight.update.mockResolvedValue({
      id: ids.highlight,
      bounding_box: { x: 0, y: 0, width: 1, height: 1 },
      rects: null,
    });
    await t.controller.updateHighlight(ids.participant, ids.highlight, {
      note: 'New note',
    });
    expect(
      firstArg<{ data: Record<string, unknown> }>(t.w.mocks.pDFHighlight.update)
        .data,
    ).toEqual({
      note: 'New note',
      is_comment: true,
      edited_at: expect.any(Date),
    });
    await t.controller.updateHighlight(ids.participant, ids.highlight, {
      note: '',
    });
    expect(t.w.mocks.pDFHighlight.update.mock.calls[1][0].data).toEqual({
      note: null,
      is_comment: false,
    });
    const shown = await t.controller.updateHighlight(
      ids.participant,
      ids.highlight,
      { color: 'red' },
    );
    expect(shown.rects).toEqual([{ x: 0, y: 0, width: 1, height: 1 }]);
  });
});
