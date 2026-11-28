import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Optional,
  Post,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { DoiService } from './doi.service';
import { FetchDoiDto } from './dto/fetch-doi.dto';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { PrismaService } from '../../prisma/prisma.service';
import { assertChatAccess } from '../../common/access/chat-access';
import { LiveEvents } from '../../yjs/live-events.service';

@Controller('doi')
export class DoiController {
  constructor(
    private readonly doiService: DoiService,
    private readonly prisma: PrismaService,
    @Optional() private readonly live?: LiveEvents,
  ) {}

  /** Downloads an open-access paper and adds it to a chat the person may write in. */
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  @Post('fetch')
  @HttpCode(HttpStatus.OK)
  async fetchDoiPDF(
    @CurrentUser('id') userId: string,
    @Body() dto: FetchDoiDto,
  ) {
    await assertChatAccess(this.prisma, userId, dto.chatId, 'write');
    const pdf = await this.doiService.fetchDoiPDF({
      doi: dto.doi,
      chatId: dto.chatId,
      userId,
    });
    // Everyone else with the chat open sees the paper arrive.
    this.live?.paper(dto.chatId, pdf.id, 'added', userId);
    return pdf;
  }
}
