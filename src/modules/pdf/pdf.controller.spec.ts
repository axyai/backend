import { ConfigService } from '@nestjs/config';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { EXTRACTIONS_PER_HOUR, PDFController } from './pdf.controller';
import { PDFService } from './pdf.service';
import { StorageService } from '../storage/storage.service';
import type { WorkspaceQuotaService } from '../collaboration/workspace-quota.service';
import { CreatePDFDto } from './dto/create-pdf.dto';
import { CreateHighlightDto } from './dto/create-highlight.dto';
import { SaveParsedMarkdownDto } from './dto/parsed-markdown.dto';
import {
  firstArg,
  ids,
  pipeBody,
  pipeErrors,
  world,
} from '../../common/access/fake-prisma.testing-spec';

/** A storage service built from settings with no bucket credentials, so nothing can reach a bucket. */
function storage(): StorageService {
  const config = new ConfigService({
    BUCKET_ENV: 'test',
    BUCKET_BASE_URL: 'https://bucket.example',
  });
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  return new StorageService(config, {} as WorkspaceQuotaService);
}

describe('PDFs', () => {
  let mocks: ReturnType<typeof world>['mocks'];
  let controller: PDFController;
  let storageService: StorageService;
  let signView: jest.SpyInstance;
  let arrived: jest.SpyInstance;
  let room: jest.SpyInstance;

  beforeEach(() => {
    const w = world();
    mocks = w.mocks;
    storageService = storage();
    signView = jest
      .spyOn(storageService, 'generatePresignedViewUrl')
      .mockResolvedValue('https://signed.example');
    arrived = jest.spyOn(storageService, 'objectSize').mockResolvedValue(1000);
    room = jest
      .spyOn(storageService, 'ensureRoom')
      .mockResolvedValue([]);
    const service = new PDFService(
      w.prisma,
      storageService,
      new ConfigService({}),
    );
    controller = new PDFController(service, w.prisma);
    mocks.pDF.create.mockResolvedValue({ id: 'new-pdf' });
    mocks.pDFHighlight.create.mockResolvedValue({ id: 'new-highlight' });
  });

  const upload = (key: string, chatId = ids.chat) =>
    pipeBody(CreatePDFDto, {
      chatId,
      fileName: 'paper.pdf',
      fileSize: 1000,
      s3Url: 'https://evil.example/x',
      s3Key: key,
      sourceType: 'upload',
      uploadedBy: ids.stranger,
    });

  describe('POST /pdfs', () => {
    it('drops uploadedBy and s3Url from the body', async () => {
      const dto = await upload('k');
      expect(dto).not.toHaveProperty('uploadedBy');
      expect(dto).not.toHaveProperty('s3Url');
    });

    it('records a PDF whose key the server issued to the caller for that chat, and builds its address itself', async () => {
      const key = `test/pdfs/usr_${ids.participant}/chat_${ids.chat}/1700000000000_paper.pdf`;
      await controller.createPDF(ids.participant, await upload(key));
      const data = firstArg<{
        data: { s3_key: string; s3_url: string; uploaded_by: string };
      }>(mocks.pDF.create).data;
      expect(data).toMatchObject({
        s3_key: key,
        s3_url: `https://bucket.example/${key}`,
        uploaded_by: ids.participant,
      });
    });

    it.each([
      [
        'another person',
        `test/pdfs/usr_${ids.stranger}/chat_${ids.chat}/1_paper.pdf`,
      ],
      [
        'another chat',
        `test/pdfs/usr_${ids.participant}/chat_${ids.otherChat}/1_paper.pdf`,
      ],
      [
        'another folder',
        `test/images/usr_${ids.participant}/chat_${ids.chat}/1_a.png`,
      ],
      [
        'another environment',
        `prod/pdfs/usr_${ids.participant}/chat_${ids.chat}/1_a.pdf`,
      ],
      [
        'a path escape',
        `test/pdfs/usr_${ids.participant}/chat_${ids.chat}/../../x`,
      ],
      ['an arbitrary key', 'secrets/backup.sql'],
    ])('refuses a key that belongs to %s', async (_label, key) => {
      await expect(
        controller.createPDF(ids.participant, await upload(key)),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.pDF.create).not.toHaveBeenCalled();
    });

    it('answers 404 when the caller is not in the chat', async () => {
      const key = `test/pdfs/usr_${ids.stranger}/chat_${ids.chat}/1_paper.pdf`;
      await expect(
        controller.createPDF(ids.stranger, await upload(key)),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    const issued = `test/pdfs/usr_${ids.participant}/chat_${ids.chat}/1700000000000_paper.pdf`;

    it('records the size the bucket holds, not the size the request declares', async () => {
      arrived.mockResolvedValue(4321);
      await controller.createPDF(ids.participant, await upload(issued));
      expect(
        firstArg<{ data: { file_size: number } }>(mocks.pDF.create).data
          .file_size,
      ).toBe(4321);
      expect(room).toHaveBeenCalledWith(
        ids.participant,
        { chatId: ids.chat },
        4321,
      );
    });

    it('refuses a file larger than the plan uploads however small it was declared', async () => {
      arrived.mockResolvedValue(50 * 1024 * 1024);
      await expect(
        controller.createPDF(ids.participant, await upload(issued)),
      ).rejects.toMatchObject({ status: 402 });
      expect(mocks.pDF.create).not.toHaveBeenCalled();
    });

    it('refuses a file that never arrived', async () => {
      arrived.mockResolvedValue(null);
      await expect(
        controller.createPDF(ids.participant, await upload(issued)),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.pDF.create).not.toHaveBeenCalled();
    });

    it('refuses to record the same upload twice, so one stored file is never counted once and kept twice', async () => {
      mocks.pDF.findFirst.mockResolvedValue({ id: 'earlier' });
      await expect(
        controller.createPDF(ids.participant, await upload(issued)),
      ).rejects.toMatchObject({ status: 409 });
      expect(mocks.pDF.create).not.toHaveBeenCalled();
    });

    it('refuses when the chat or the account has no room for the file as it arrived', async () => {
      room.mockRejectedValue(new ForbiddenException({ reason: 'x' }));
      await expect(
        controller.createPDF(ids.participant, await upload(issued)),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(mocks.pDF.create).not.toHaveBeenCalled();
    });
  });

  it('signs a download only for someone in the PDF chat', async () => {
    await expect(
      controller.getPDF(ids.stranger, ids.pdf),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(signView).not.toHaveBeenCalled();
  });

  describe('highlights and references', () => {
    it('validates the box and drops createdBy', async () => {
      const dto = await pipeBody(CreateHighlightDto, {
        pdfId: ids.pdf,
        pageNumber: 1,
        textContent: 'x',
        boundingBox: { x: 1, y: 2, width: 3, height: 4, extra: 'drop' },
        createdBy: ids.stranger,
      });
      expect(dto).not.toHaveProperty('createdBy');
      expect(
        await pipeErrors(CreateHighlightDto, {
          pdfId: ids.pdf,
          pageNumber: 1,
          textContent: 'x',
          boundingBox: { x: 'left', y: 2, width: 3, height: 4 },
        }),
      ).toContain(
        'Give the highlight a box on the page: x, y, width, and height as numbers, with no negative size.',
      );
    });

    it('stores only the four numbers of the box', async () => {
      await controller.createHighlight(ids.participant, {
        pdfId: ids.pdf,
        pageNumber: 1,
        textContent: 'x',
        boundingBox: { x: 1, y: 2, width: 3, height: 4, extra: 'drop' } as {
          x: number;
          y: number;
          width: number;
          height: number;
        },
      });
      expect(
        firstArg<{ data: { bounding_box: unknown } }>(mocks.pDFHighlight.create)
          .data.bounding_box,
      ).toEqual({ x: 1, y: 2, width: 3, height: 4 });
    });

    it('creates a highlight only on a PDF the caller can see', async () => {
      await expect(
        controller.createHighlight(ids.participant, {
          pdfId: ids.otherPdf,
          pageNumber: 1,
          textContent: 'x',
          boundingBox: { x: 1, y: 1, width: 1, height: 1 },
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.pDFHighlight.create).not.toHaveBeenCalled();
    });

    it('lets only the author change a highlight, and hides other chats', async () => {
      mocks.pDFHighlight.findUnique.mockResolvedValue({
        id: ids.highlight,
        created_by: ids.participant,
        pdf_id: ids.pdf,
        pdf: { chat_id: ids.chat },
      });
      await expect(
        controller.updateHighlight(ids.owner, ids.highlight, { color: '#fff' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      await expect(
        controller.deleteHighlight(ids.stranger, ids.highlight),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('refuses a reference to a highlight in another chat', async () => {
      mocks.pDFHighlight.findUnique.mockResolvedValue({
        pdf: { chat_id: ids.otherChat },
      });
      await expect(
        controller.createReference(ids.participant, {
          messageId: ids.message,
          highlightId: ids.otherHighlight,
          referenceText: 'x',
          position: 0,
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.pDFReference.create).not.toHaveBeenCalled();
    });
  });

  it('keeps the edited pages of a document and drops unknown fields', async () => {
    const dto = await pipeBody(SaveParsedMarkdownDto, {
      pdfId: ids.pdf,
      version: 1,
      pages: [
        {
          pageNumber: 1,
          markdown: '# Title',
          paragraphs: [{ id: 'p1', content: 'Text', edited: true, x: 1 }],
        },
      ],
      injected: true,
    });
    expect(dto).not.toHaveProperty('injected');
    expect(dto.pages[0].paragraphs[0]).toEqual({
      id: 'p1',
      content: 'Text',
      edited: true,
    });
  });
  it('reads a paper through the document service at most a few times an hour for each person: each read is a whole run of that service, on Axya’s account', async () => {
    const extract = jest.fn().mockResolvedValue({ pages: [] });
    const metered = new PDFController(
      {
        extractPDFText: extract,
        extractPDFTextFromPages: extract,
      } as unknown as PDFService,
      world().prisma,
    );
    for (let i = 0; i < EXTRACTIONS_PER_HOUR; i += 1)
      await (i % 2
        ? metered.extractPDFText(ids.participant, ids.pdf)
        : metered.extractPDFTextFromPages(ids.participant, ids.pdf, {
            pageNumbers: [1],
          }));
    expect(extract).toHaveBeenCalledTimes(EXTRACTIONS_PER_HOUR);
    for (const again of [
      () => metered.extractPDFText(ids.participant, ids.pdf),
      () =>
        metered.extractPDFTextFromPages(ids.participant, ids.pdf, {
          pageNumbers: [1],
        }),
    ])
      await expect(again()).rejects.toMatchObject({ status: 429 });
    expect(extract).toHaveBeenCalledTimes(EXTRACTIONS_PER_HOUR);
    // Another person in the chat has their own count.
    await metered.extractPDFText(ids.owner, ids.pdf);
    expect(extract).toHaveBeenCalledTimes(EXTRACTIONS_PER_HOUR + 1);
  });
});
