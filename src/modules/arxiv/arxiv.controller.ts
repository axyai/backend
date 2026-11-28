import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Optional,
  Post,
  Query,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ArxivService } from './arxiv.service';
import { FetchArxivDto, SearchArxivDto } from './dto/fetch-arxiv.dto';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { PrismaService } from '../../prisma/prisma.service';
import { assertChatAccess } from '../../common/access/chat-access';
import { LiveEvents } from '../../yjs/live-events.service';

@Controller('arxiv')
export class ArxivController {
  constructor(
    private readonly arxivService: ArxivService,
    private readonly prisma: PrismaService,
    @Optional() private readonly live?: LiveEvents,
  ) {}

  /** Downloads a paper and adds it to a chat the person may write in. */
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  @Post('fetch')
  @HttpCode(HttpStatus.OK)
  async fetchArxivPDF(
    @CurrentUser('id') userId: string,
    @Body() dto: FetchArxivDto,
  ) {
    await assertChatAccess(this.prisma, userId, dto.chatId, 'write');
    const pdf = await this.arxivService.fetchArxivPDF({
      arxivId: dto.arxivId,
      chatId: dto.chatId,
      userId,
    });
    // Everyone else with the chat open sees the paper arrive.
    this.live?.paper(dto.chatId, pdf.id, 'added', userId);
    return pdf;
  }

  @Get('search')
  async searchArxiv(@Query() dto: SearchArxivDto) {
    return this.arxivService.searchArxiv(dto);
  }
}
