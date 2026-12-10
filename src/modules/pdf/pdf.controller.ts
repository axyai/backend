import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Optional,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { PDFService } from './pdf.service';
import { CreatePDFDto } from './dto/create-pdf.dto';
import {
  CreateHighlightDto,
  UpdateHighlightDto,
} from './dto/create-highlight.dto';
import { CreateReferenceDto } from './dto/create-reference.dto';
import {
  ExtractPagesDto,
  SaveParsedMarkdownDto,
} from './dto/parsed-markdown.dto';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { PrismaService } from '../../prisma/prisma.service';
import {
  assertChatAccess,
  assertHighlightAccess,
  assertMessageAccess,
  assertPdfAccess,
} from '../../common/access/chat-access';
import { PlanLimitsService } from '../../common/plan-limits.service';
import { UserRateLimit } from '../../ai/ai-limits';
import { LiveEvents } from '../../yjs/live-events.service';
import { TrashService } from '../../trash/trash.service';

export const EXTRACTIONS_PER_HOUR = 6;

/** Every route here checks the person can read, or write in, the chat the PDF, highlight, or message belongs to, and answers 404 when they cannot see it. */
@Controller('pdfs')
export class PDFController {
  constructor(
    private readonly pdfService: PDFService,
    private readonly prisma: PrismaService,
    @Optional() plans?: PlanLimitsService,
    /** Tells everyone in the chat about a paper added or removed. */
    @Optional() private readonly live?: LiveEvents,
    /** Removing a paper moves it to the trash (trash/trash.service.ts). */
    @Optional() trash?: TrashService,
  ) {
    this.plans = plans ?? new PlanLimitsService(prisma);
    this.trash = trash ?? new TrashService(prisma, undefined, live);
  }

  private readonly trash: TrashService;

  private readonly plans: PlanLimitsService;

  /** Runs of the document service one person may ask for in an hour through the two extract routes below; replaced in tests. Each run downloads the whole paper and has the service read every page of it on Axya's account, whatever the plan, so it is counted by person, not only by address. */
  extractions = new UserRateLimit(EXTRACTIONS_PER_HOUR, 3_600_000);

  /** Records an uploaded PDF at the size the bucket holds (the declared `fileSize` is not what decides). A file larger than the person's plan uploads is refused with 402 `code: "plan_limit"`, one with no room in the chat or the account with 403; each recorded file is counted in the month's `files_uploaded`. */
  @Post()
  @HttpCode(HttpStatus.CREATED)
  async createPDF(
    @CurrentUser('id') userId: string,
    @Body() dto: CreatePDFDto,
  ) {
    await assertChatAccess(this.prisma, userId, dto.chatId, 'write');
    const bytes = await this.pdfService.arrivedSize(userId, dto);
    await this.plans.assertFileSize(userId, bytes);
    await this.pdfService.ensureRoom(userId, dto.chatId, bytes);
    const pdf = await this.pdfService.createUploadedPDF(userId, {
      ...dto,
      fileSize: bytes,
    });
    await this.plans
      .count(userId, 'files_uploaded', 1, null)
      .catch(() => undefined);
    const added = pdf as { id?: string; file_name?: string } | null;
    if (added?.id)
      this.live?.paper(dto.chatId, added.id, 'added', userId, {
        file_name: added.file_name ?? null,
      });
    return pdf;
  }

  @Get(':id')
  async getPDF(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    await assertPdfAccess(this.prisma, userId, id, 'read');
    return this.pdfService.getPDF(id);
  }

  /** Whether the server has read the PDF's text: `{ id, text_status: "pending" | "ready" | "failed", text_error, total_pages, parsed_at, text_attempts }`. */
  @Get(':id/text-state')
  async getTextState(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    await assertPdfAccess(this.prisma, userId, id, 'read');
    return this.pdfService.textState(id);
  }

  /** Reads the PDF's text again, for Retry after a failure. Anyone who may write in the chat may. */
  @Post(':id/text')
  @HttpCode(HttpStatus.ACCEPTED)
  async retryText(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    await assertPdfAccess(this.prisma, userId, id, 'write');
    return this.pdfService.retryText(id);
  }

  /** One page's text as the server read it: `{ pdf_id, page, text }`. Source offsets count characters in this text. */
  @Get(':id/pages/:page')
  async getPageText(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('page', new ParseIntPipe({ errorHttpStatusCode: 400 })) page: number,
  ) {
    await assertPdfAccess(this.prisma, userId, id, 'read');
    return this.pdfService.getPageText(id, page);
  }

  @Get('chat/:chatId')
  async getPDFsForChat(
    @CurrentUser('id') userId: string,
    @Param('chatId', ParseUUIDPipe) chatId: string,
  ) {
    await assertChatAccess(this.prisma, userId, chatId, 'read');
    return this.pdfService.getPDFsForChat(chatId);
  }

  /** Moves the paper to the trash; its uploader or the chat's owner may. Answers `{ kind: "paper", id, trashed: true, deleted_at, purge_at }`; the chat hears `paper.changed` with change "deleted" and `trash: "moved"`, and its passages leave the assistant's reach at once. */
  @Delete(':id')
  deletePDF(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.trash.movePaper(userId, id);
  }

  /** Deletes the paper and its stored file for good; its uploader or the chat's owner may. The app does this only from the trash (DELETE /trash/paper/:id); this older route stays for scripts. */
  @Delete(':id/permanent')
  @HttpCode(HttpStatus.NO_CONTENT)
  async permanentlyDeletePDF(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    await this.trash.deletePaperNow(userId, id);
  }

  @Post('highlights')
  @HttpCode(HttpStatus.CREATED)
  async createHighlight(
    @CurrentUser('id') userId: string,
    @Body() dto: CreateHighlightDto,
  ) {
    await assertPdfAccess(this.prisma, userId, dto.pdfId, 'write');
    return this.pdfService.createHighlight(userId, dto);
  }

  @Put('highlights/:id')
  async updateHighlight(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateHighlightDto,
  ) {
    await assertHighlightAccess(this.prisma, userId, id, 'write');
    return this.pdfService.updateHighlight(id, dto, userId);
  }

  @Delete('highlights/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async deleteHighlight(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    await assertHighlightAccess(this.prisma, userId, id, 'write');
    await this.pdfService.deleteHighlight(id, userId);
  }

  @Get(':pdfId/highlights')
  async getHighlightsForPDF(
    @CurrentUser('id') userId: string,
    @Param('pdfId', ParseUUIDPipe) pdfId: string,
  ) {
    await assertPdfAccess(this.prisma, userId, pdfId, 'read');
    return this.pdfService.getHighlightsForPDF(pdfId);
  }

  @Post('references')
  @HttpCode(HttpStatus.CREATED)
  async createReference(
    @CurrentUser('id') userId: string,
    @Body() dto: CreateReferenceDto,
  ) {
    const { row } = await assertMessageAccess(
      this.prisma,
      userId,
      dto.messageId,
      'write',
    );
    return this.pdfService.createReference(dto, row.chat_id);
  }

  @Get('messages/:messageId/references')
  async getReferencesForMessage(
    @CurrentUser('id') userId: string,
    @Param('messageId', ParseUUIDPipe) messageId: string,
  ) {
    await assertMessageAccess(this.prisma, userId, messageId, 'read');
    return this.pdfService.getReferencesForMessage(messageId);
  }

  @Get(':id/parsed-markdown')
  async getParsedMarkdown(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<unknown> {
    await assertPdfAccess(this.prisma, userId, id, 'read');
    return this.pdfService.getParsedMarkdown(id) as Promise<unknown>;
  }

  @Put(':id/parsed-markdown')
  async saveParsedMarkdown(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SaveParsedMarkdownDto,
  ) {
    await assertPdfAccess(this.prisma, userId, id, 'write');
    await this.pdfService.saveParsedMarkdown(id, dto);
    return { success: true };
  }

  @Get(':id/extract-text')
  async extractPDFText(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Query('splitPages') splitPages?: string,
  ) {
    await assertPdfAccess(this.prisma, userId, id, 'read');
    this.takeExtraction(userId);
    return this.pdfService.extractPDFText(id, {
      splitPages: splitPages !== 'false',
    });
  }

  @Post(':id/extract-pages')
  @HttpCode(HttpStatus.OK)
  async extractPDFTextFromPages(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ExtractPagesDto,
  ) {
    await assertPdfAccess(this.prisma, userId, id, 'read');
    this.takeExtraction(userId);
    return this.pdfService.extractPDFTextFromPages(id, dto.pageNumbers);
  }

  /** Counts one run of the document service for this person, answering 429 when the hour's are used. */
  private takeExtraction(userId: string): void {
    const taken = this.extractions.take(userId);
    if (!taken.ok)
      throw new HttpException(
        {
          message: `You have read papers this way many times this hour. Wait ${Math.ceil(taken.retryAfter / 60)} minutes, then try again.`,
          code: 'rate_limited',
          retry_after: taken.retryAfter,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
  }
}
