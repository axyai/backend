import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';
import { CreatePDFDto, NewPdfRecord } from './dto/create-pdf.dto';
import {
  CreateHighlightDto,
  UpdateHighlightDto,
} from './dto/create-highlight.dto';
import { CreateReferenceDto } from './dto/create-reference.dto';
import { SaveParsedMarkdownDto } from './dto/parsed-markdown.dto';
import {
  HIGHLIGHT_NOT_FOUND,
  PDF_NOT_FOUND,
} from '../../common/access/chat-access';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { signInternalRequest } from '../../common/internal-hmac';
import { PdfReadingService } from './pdf-reading.service';
import { NotificationTriggers } from '../../notifications/notification-triggers.service';
import { LIVE_PDF } from '../../common/access/trash';
import { siteUrls } from '../../common/site';

const AUTHOR = {
  select: { id: true, username: true, full_name: true, avatar_url: true },
} as const;

/** A highlight's rectangle on its page, each value a percentage of the page's width or height. */
export type PageRect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

/** The smallest box holding every rectangle, for the older `bounding_box` column. */
export function unionRect(rects: PageRect[]): PageRect {
  const left = Math.min(...rects.map((r) => r.x));
  const top = Math.min(...rects.map((r) => r.y));
  const right = Math.max(...rects.map((r) => r.x + r.width));
  const bottom = Math.max(...rects.map((r) => r.y + r.height));
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/** A highlight as the routes return it: the stored row, plus `rects` (the stored rectangles, or the one bounding box of an older row), `author` (the person who made it), and `edited_at`. */
export function highlightView<
  T extends { bounding_box: unknown; rects?: unknown; creator?: unknown },
>(row: T) {
  const rects =
    Array.isArray(row.rects) && row.rects.length > 0
      ? (row.rects as PageRect[])
      : [row.bounding_box as PageRect];
  return { ...row, rects, author: row.creator ?? null };
}

@Injectable()
export class PDFService {
  private readonly logger = new Logger(PDFService.name);

  constructor(
    private prisma: PrismaService,
    private storageService: StorageService,
    private configService: ConfigService,
    @Optional() private readonly reading?: PdfReadingService,
    /** Tells whoever made a highlight a comment covers (notifications/). */
    @Optional() private readonly notify?: NotificationTriggers,
  ) {}

  /** The size of an upload as the bucket holds it, after checking the key is one the server issued to this person for this chat and that no paper records it yet: 400 for a key that is not theirs or a file that never arrived, 409 for one already recorded. */
  async arrivedSize(userId: string, dto: CreatePDFDto): Promise<number> {
    this.assertIssued(userId, dto);
    const bytes = await this.storageService.objectSize(dto.s3Key);
    if (!bytes)
      throw new BadRequestException(
        'The file did not arrive. Upload it again from the chat.',
      );
    // trash: any row, in the trash or not: one stored file is counted once.
    const earlier = await this.prisma.pDF.findFirst({
      where: { s3_key: dto.s3Key },
      select: { id: true },
    });
    if (earlier)
      throw new ConflictException(
        'That upload is already in the chat. Upload the file again to add another copy.',
      );
    return bytes;
  }

  /** Throws 403 unless the chat and the person's account have room for `bytes` more. */
  async ensureRoom(userId: string, chatId: string, bytes: number) {
    await this.storageService.ensureRoom(userId, { chatId }, bytes);
  }

  private assertIssued(userId: string, dto: CreatePDFDto) {
    if (!this.storageService.isIssuedPdfKey(dto.s3Key, userId, dto.chatId)) {
      throw new BadRequestException(
        'That file was not uploaded by you to this chat. Upload it again from the chat.',
      );
    }
  }

  /**
   * Records a PDF the browser uploaded. Callers check the person may write in the chat first and pass the size the bucket holds (`arrivedSize`); this checks again that the key is one the server issued to this person for this chat, so a record can never point at someone else's object.
   */
  async createUploadedPDF(userId: string, dto: CreatePDFDto) {
    this.assertIssued(userId, dto);
    return this.createPDF({
      chatId: dto.chatId,
      fileName: dto.fileName,
      fileSize: dto.fileSize,
      s3Key: dto.s3Key,
      sourceType: 'upload',
      uploadedBy: userId,
    });
  }

  /**
   * Writes a PDF record from values the server has already checked or chosen.
   */
  async createPDF(record: NewPdfRecord) {
    try {
      const pdf = await this.prisma.pDF.create({
        data: {
          chat_id: record.chatId,
          file_name: record.fileName,
          file_size: record.fileSize,
          s3_url: this.storageService.publicUrl(record.s3Key),
          s3_key: record.s3Key,
          source_type: record.sourceType,
          arxiv_id: record.arxivId,
          doi: record.doi,
          uploaded_by: record.uploadedBy,
        },
        include: {
          chat: {
            select: {
              id: true,
              title: true,
            },
          },
          uploader: {
            select: {
              id: true,
              username: true,
              full_name: true,
            },
          },
        },
      });

      this.logger.log(`Created PDF record: ${pdf.id}`);
      // Its text is read in the background; the PDF answers with text_status "pending" until then.
      this.reading?.schedule(pdf.id, { bytes: record.bytes });
      return pdf;
    } catch (error) {
      this.logger.error(`Failed to create PDF: ${error.message}`);
      throw error;
    }
  }

  /**
   * Get a PDF by ID
   */
  async getPDF(id: string) {
    // trash: read after the route's assertPdfAccess, which refuses a paper in the trash.
    const pdf = await this.prisma.pDF.findUnique({
      where: { id },
      include: {
        chat: {
          select: {
            id: true,
            title: true,
          },
        },
        highlights: {
          orderBy: {
            created_at: 'asc',
          },
          include: { creator: AUTHOR },
        },
      },
    });

    if (!pdf) {
      throw new NotFoundException(PDF_NOT_FOUND);
    }
    this.reading?.resumeIfLost([pdf]);

    // Generate pre-signed URL for viewing (1 hour expiry)
    const viewUrl = await this.storageService.generatePresignedViewUrl(
      pdf.s3_key,
      3600,
    );

    return {
      ...pdf,
      highlights: pdf.highlights.map(highlightView),
      s3_url: viewUrl, // Replace static URL with pre-signed URL
    };
  }

  /**
   * Get PDFs for a chat
   */
  async getPDFsForChat(chatId: string) {
    const pdfs = await this.prisma.pDF.findMany({
      where: {
        chat_id: chatId,
        ...LIVE_PDF,
      },
      orderBy: {
        uploaded_at: 'desc',
      },
      include: {
        uploader: {
          select: {
            id: true,
            username: true,
            full_name: true,
          },
        },
        highlights: {
          select: {
            id: true,
            page_number: true,
            color: true,
          },
        },
      },
    });

    this.reading?.resumeIfLost(pdfs);
    // Generate pre-signed URLs for all PDFs
    return Promise.all(
      pdfs.map(async (pdf) => {
        const viewUrl = await this.storageService.generatePresignedViewUrl(
          pdf.s3_key,
          3600,
        );
        return {
          ...pdf,
          s3_url: viewUrl,
        };
      }),
    );
  }

  /**
   * Create a highlight
   */
  async createHighlight(userId: string, dto: CreateHighlightDto) {
    // Only the numbers are copied, so nothing else in the body reaches the row.
    const rects = dto.rects?.map((r) => ({
      x: r.x,
      y: r.y,
      width: r.width,
      height: r.height,
    }));
    const box = dto.boundingBox
      ? {
          x: dto.boundingBox.x,
          y: dto.boundingBox.y,
          width: dto.boundingBox.width,
          height: dto.boundingBox.height,
        }
      : unionRect(rects!);
    try {
      const highlight = await this.prisma.pDFHighlight.create({
        data: {
          pdf_id: dto.pdfId,
          page_number: dto.pageNumber,
          text_content: dto.textContent,
          bounding_box: box,
          ...(rects ? { rects: rects } : {}),
          color: dto.color || '#fbbf24',
          note: dto.note,
          is_comment: dto.isComment ?? Boolean(dto.note?.trim()),
          created_by: userId,
        },
        include: { creator: AUTHOR },
      });

      this.logger.log(`Created highlight: ${highlight.id}`);
      if (highlight.is_comment && highlight.note?.trim())
        void this.notify?.highlightCommented({
          highlightId: highlight.id,
          actorId: userId,
        });
      return highlightView(highlight);
    } catch (error) {
      this.logger.error(
        `Failed to create highlight: ${error.message}`,
        error.stack,
      );
      throw error;
    }
  }

  /**
   * Update a highlight
   */
  /** Callers check the person can see the highlight's chat; only its author may change it. */
  async updateHighlight(id: string, dto: UpdateHighlightDto, userId: string) {
    const highlight = await this.prisma.pDFHighlight.findUnique({
      where: { id },
    });

    if (!highlight) {
      throw new NotFoundException(HIGHLIGHT_NOT_FOUND);
    }

    if (highlight.created_by !== userId) {
      throw new ForbiddenException('You can only change highlights you made.');
    }

    // A changed note is an edit of the comment; an empty note turns a comment back into a plain highlight unless is_comment says otherwise.
    const note = dto.note === undefined ? undefined : dto.note?.trim() || null;
    const noteChanged = note !== undefined && note !== highlight.note;
    const updated = await this.prisma.pDFHighlight.update({
      where: { id },
      data: {
        ...(dto.color !== undefined ? { color: dto.color } : {}),
        ...(note !== undefined ? { note } : {}),
        ...(dto.is_comment !== undefined
          ? { is_comment: dto.is_comment }
          : note !== undefined
            ? { is_comment: note !== null }
            : {}),
        ...(noteChanged && highlight.note && note
          ? { edited_at: new Date() }
          : {}),
      },
      include: { creator: AUTHOR },
    });
    // A highlight that gains a comment is a new comment for whoever's highlight it covers.
    if (!highlight.note?.trim() && updated.note?.trim() && updated.is_comment)
      void this.notify?.highlightCommented({
        highlightId: id,
        actorId: userId,
      });
    return highlightView(updated);
  }

  /**
   * Delete a highlight
   */
  async deleteHighlight(id: string, userId: string) {
    const highlight = await this.prisma.pDFHighlight.findUnique({
      where: { id },
    });

    if (!highlight) {
      throw new NotFoundException(HIGHLIGHT_NOT_FOUND);
    }

    if (highlight.created_by !== userId) {
      throw new ForbiddenException('You can only delete highlights you made.');
    }

    await this.prisma.pDFHighlight.delete({
      where: { id },
    });

    this.logger.log(`Deleted highlight: ${id}`);
  }

  /**
   * Get highlights for a PDF
   */
  async getHighlightsForPDF(pdfId: string) {
    const rows = await this.prisma.pDFHighlight.findMany({
      where: { pdf_id: pdfId },
      orderBy: {
        created_at: 'asc',
      },
      include: { creator: AUTHOR },
    });
    return rows.map(highlightView);
  }

  /** The text the server read from one page, which source offsets count into. 404 while the PDF has not been read, or for a page it does not have. */
  async getPageText(pdfId: string, page: number) {
    const row = await this.prisma.pdfPage.findUnique({
      where: { pdf_id_page_number: { pdf_id: pdfId, page_number: page } },
      select: { page_number: true, text: true },
    });
    if (!row)
      throw new NotFoundException(
        'That page has no text yet. The PDF may still be being read, or it has no such page.',
      );
    return { pdf_id: pdfId, page: row.page_number, text: row.text };
  }

  /** Reads the PDF's text again (Retry after a failure, or a lost read) and answers with its state, pending. */
  async retryText(pdfId: string) {
    if (!this.reading)
      throw new BadRequestException(
        'Reading PDFs is not available on this server.',
      );
    // trash: read after the route's assertPdfAccess.
    const pdf = await this.prisma.pDF.findUnique({
      where: { id: pdfId },
      select: { id: true, text_status: true },
    });
    if (!pdf) throw new NotFoundException(PDF_NOT_FOUND);
    this.reading.schedule(pdfId, { force: true });
    return this.textState(pdfId);
  }

  /** The PDF's reading state, as the reader polls it. */
  async textState(pdfId: string) {
    // trash: read after the route's assertPdfAccess.
    const pdf = await this.prisma.pDF.findUnique({
      where: { id: pdfId },
      select: {
        id: true,
        text_status: true,
        text_error: true,
        total_pages: true,
        pages_read: true,
        text_notice: true,
        parsed_at: true,
        text_attempts: true,
        text_source: true,
        optical_done: true,
        optical_total: true,
        text_reader: true,
      },
    });
    if (!pdf) throw new NotFoundException(PDF_NOT_FOUND);
    return pdf;
  }

  /**
   * Create a PDF reference in a message
   */
  /** Callers check the person may write in the message's chat; the highlight must be on a PDF in that same chat, so a reference cannot reach into another chat. */
  async createReference(dto: CreateReferenceDto, messageChatId: string) {
    const highlight = await this.prisma.pDFHighlight.findUnique({
      where: { id: dto.highlightId },
      select: { pdf: { select: { chat_id: true } } },
    });
    if (!highlight || highlight.pdf.chat_id !== messageChatId) {
      throw new NotFoundException(HIGHLIGHT_NOT_FOUND);
    }

    try {
      const reference = await this.prisma.pDFReference.create({
        data: {
          message_id: dto.messageId,
          highlight_id: dto.highlightId,
          reference_text: dto.referenceText,
          position: dto.position,
        },
        include: {
          highlight: {
            include: {
              pdf: {
                select: {
                  id: true,
                  file_name: true,
                  s3_url: true,
                },
              },
            },
          },
        },
      });

      this.logger.log(`Created PDF reference: ${reference.id}`);
      return reference;
    } catch (error) {
      this.logger.error(`Failed to create reference: ${error.message}`);
      throw error;
    }
  }

  /**
   * Get references for a message
   */
  async getReferencesForMessage(messageId: string) {
    return this.prisma.pDFReference.findMany({
      where: { message_id: messageId },
      orderBy: {
        position: 'asc',
      },
      include: {
        highlight: {
          include: {
            pdf: {
              select: {
                id: true,
                file_name: true,
                s3_url: true,
              },
            },
          },
        },
      },
    });
  }

  /**
   * Extract text content from a PDF for chat context
   * Downloads the PDF from S3 and uses LangChain PDFLoader to parse it
   */
  async extractPDFText(pdfId: string, options?: { splitPages?: boolean }) {
    // trash: read after the route's assertPdfAccess.
    const pdf = await this.prisma.pDF.findUnique({
      where: { id: pdfId },
    });

    if (!pdf) {
      throw new NotFoundException(PDF_NOT_FOUND);
    }

    try {
      // Download PDF from S3
      const pdfBuffer = await this.storageService.downloadFile(pdf.s3_key);

      // Call Python Marker OCR server for extraction
      const FormData = (await import('form-data')).default;
      const formData = new FormData();
      formData.append('file', pdfBuffer, {
        filename: pdf.file_name || 'document.pdf',
        contentType: 'application/pdf',
      });

      formData.append('service_id', 'marker');

      const extractPath = '/v1/extract/document';
      // The body is signed with the request (common/internal-hmac.ts), so the form is sent as the exact bytes signed.
      const body = formData.getBuffer();
      const hmacHeaders = signInternalRequest(
        this.configService.get<string>('INTERNAL_API_SECRET', ''),
        'POST',
        extractPath,
        body,
      );

      const ocrResponse = await axios.post(
        `${siteUrls().ai}${extractPath}`,
        body,
        {
          headers: {
            ...formData.getHeaders(),
            ...hmacHeaders,
          },
          timeout: 300000, // 5 minutes for large PDFs
          maxContentLength: 100 * 1024 * 1024,
        },
      );

      // Response is { page_num: markdown_content } e.g. { "1": "# Title\n...", "2": "..." }
      const pageMap: Record<string, string> = ocrResponse.data;
      const pageNumbers = Object.keys(pageMap)
        .map(Number)
        .sort((a, b) => a - b);

      const docs = pageNumbers.map((pageNum) => ({
        pageNumber: pageNum,
        content: pageMap[String(pageNum)] || '',
        metadata: { page: pageNum, source: pdf.file_name },
      }));

      this.logger.log(
        `Extracted text from PDF via Marker OCR: ${pdfId} (${docs.length} pages)`,
      );

      const fullTextCombined = docs.map((doc) => doc.content).join('\n\n');

      const totalCharacters = fullTextCombined.length;
      const totalWords = fullTextCombined
        .split(/\s+/)
        .filter((word) => word.length > 0).length;

      return {
        pdfId: pdf.id,
        fileName: pdf.file_name,
        totalPages: docs.length,
        totalCharacters,
        totalWords,
        parsedAt: new Date().toISOString(),
        splitPages: options?.splitPages ?? true,
        documents: docs,
        fullText: fullTextCombined,
        pages: docs,
      };
    } catch (error) {
      this.logger.error(`Failed to extract PDF text: ${error.message}`);
      throw error;
    }
  }

  /**
   * Extract text from specific pages of a PDF
   */
  async extractPDFTextFromPages(pdfId: string, pageNumbers: number[]) {
    const fullExtraction = await this.extractPDFText(pdfId, {
      splitPages: true,
    });

    const selectedPages = fullExtraction.pages.filter((page) =>
      pageNumbers.includes(page.pageNumber),
    );

    return {
      pdfId: fullExtraction.pdfId,
      fileName: fullExtraction.fileName,
      totalPages: fullExtraction.totalPages,
      selectedPages: pageNumbers,
      pages: selectedPages,
      fullText: selectedPages.map((page) => page.content).join('\n\n'),
    };
  }

  /**
   * Get parsed markdown (axdoc.json) for a PDF from S3
   */
  async getParsedMarkdown(pdfId: string): Promise<any | null> {
    // trash: read after the route's assertPdfAccess.
    const pdf = await this.prisma.pDF.findUnique({
      where: { id: pdfId },
    });

    if (!pdf) {
      throw new NotFoundException(PDF_NOT_FOUND);
    }

    const axdocKey = `${pdf.s3_key}.axdoc.json`;

    try {
      const exists = await this.storageService.fileExists(axdocKey);
      if (!exists) {
        return null;
      }

      const buffer = await this.storageService.downloadFile(axdocKey);
      return JSON.parse(buffer.toString('utf-8'));
    } catch (error) {
      this.logger.error(
        `Failed to get parsed markdown for PDF ${pdfId}: ${error.message}`,
      );
      return null;
    }
  }

  /**
   * Save parsed markdown (axdoc.json) for a PDF to S3
   */
  async saveParsedMarkdown(
    pdfId: string,
    data: SaveParsedMarkdownDto,
  ): Promise<void> {
    // trash: read after the route's assertPdfAccess.
    const pdf = await this.prisma.pDF.findUnique({
      where: { id: pdfId },
    });

    if (!pdf) {
      throw new NotFoundException(PDF_NOT_FOUND);
    }

    const axdocKey = `${pdf.s3_key}.axdoc.json`;
    const document = {
      pdfId,
      version: data.version,
      extractedAt: data.extractedAt,
      pages: data.pages.map((page) => ({
        pageNumber: page.pageNumber,
        markdown: page.markdown,
        paragraphs: page.paragraphs.map((paragraph) => ({
          id: paragraph.id,
          content: paragraph.content,
          edited: paragraph.edited,
          originalContent: paragraph.originalContent,
        })),
      })),
    };
    const jsonBuffer = Buffer.from(JSON.stringify(document), 'utf-8');

    try {
      await this.storageService.uploadFile(
        axdocKey,
        jsonBuffer,
        'application/json',
      );
      this.logger.log(`Saved parsed markdown for PDF ${pdfId} to ${axdocKey}`);
    } catch (error) {
      this.logger.error(
        `Failed to save parsed markdown for PDF ${pdfId}: ${error.message}`,
      );
      throw error;
    }
  }

  /**
   * Update PDF with parsed content and sections
   */
  async updateParsedContent(
    pdfId: string,
    data: {
      fullText: string;
      sections: any[];
      totalPages: number;
    },
  ) {
    try {
      // trash: written after the route's assertPdfAccess.
      const pdf = await this.prisma.pDF.update({
        where: { id: pdfId },
        data: {
          parsed_content: data.fullText,
          sections: data.sections as any, // Store as JSON
          total_pages: data.totalPages,
          parsed_at: new Date(),
        },
      });

      this.logger.log(`Updated parsed content for PDF: ${pdfId}`);
      return pdf;
    } catch (error) {
      this.logger.error(`Failed to update parsed content: ${error.message}`);
      throw error;
    }
  }
}
