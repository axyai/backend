/**
 * Deep research routes (research.service.ts). A run is an assistant message of the chat; these routes propose its plan, approve it (edited or not), cancel it, stop it, and read it as it stands. Proposing and approving need write access to the chat; only the person who asked may approve, cancel, or stop a run, since it counts against their plan; anyone who can read the chat can read it.
 *
 *   GET  /ai/research                                     what this person's plan allows a run, and where a run can look
 *   POST /chats/:id/research                              { content, client_message_id?, provider?, model? } -> { user_message, assistant_message }
 *                                                         or { regenerate_of, provider?, model? }: a new plan for the question of a run that has ended, stored beside it as another version
 *   POST /chats/:id/research/:messageId/approve           { sub_questions?: [{ question, where[] }] } -> the run's message
 *   POST /chats/:id/research/:messageId/cancel            -> the plan's message, cancelled
 *   POST /chats/:id/research/:messageId/stop              { write?: boolean } -> the run's message
 *   GET  /chats/:id/research/:messageId                   -> the run's message as it stands
 */
import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  MaxLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { PrismaService } from '../../prisma/prisma.service';
import { assertChatAccess } from '../../common/access/chat-access';
import { REQUESTABLE_PROVIDERS } from '../dto/ai-layer.dto';
import { WHERE, type Where } from './research-format';
import { ResearchService } from './research.service';

export class ResearchStepDto {
  @IsString({ message: 'Write each sub-question as text.' })
  @Length(1, 1_000, { message: 'A sub-question is at most 300 characters.' })
  question: string;

  @IsArray({ message: 'Say where each sub-question looks.' })
  @ArrayMaxSize(4)
  @IsIn(WHERE, {
    each: true,
    message: 'A sub-question looks in papers, web, chat, or library.',
  })
  where: Where[];
}

export class ProposeResearchDto {
  /** Left out only with `regenerate_of`, which researches that run's own question again. */
  @ValidateIf((body: ProposeResearchDto) => !body.regenerate_of)
  @IsString({ message: 'Write the research question as text.' })
  @Length(1, 10_000, {
    message: 'A research question is between 1 and 10,000 characters.',
  })
  content?: string;

  @IsOptional()
  @IsUUID('all', { message: 'regenerate_of must be the id of a research run.' })
  regenerate_of?: string;

  @IsOptional()
  @IsUUID('all', { message: 'client_message_id must be a UUID.' })
  client_message_id?: string;

  @IsOptional()
  @IsIn(REQUESTABLE_PROVIDERS, {
    message: 'That provider is not one Axya knows.',
  })
  provider?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200, { message: 'That model id is too long.' })
  model?: string;
}

export class ApproveResearchDto {
  @IsOptional()
  @IsArray({ message: 'Send the sub-questions as a list.' })
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => ResearchStepDto)
  sub_questions?: ResearchStepDto[];
}

export class StopResearchDto {
  @IsOptional()
  @IsBoolean({ message: 'write must be true or false.' })
  write?: boolean;
}

@Controller()
export class ResearchController {
  constructor(
    private readonly research: ResearchService,
    private readonly prisma: PrismaService,
  ) {}

  @Get('ai/research')
  options(@CurrentUser('id') userId: string) {
    return this.research.options(userId);
  }

  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @Post('chats/:id/research')
  async propose(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) chatId: string,
    @Body() body: ProposeResearchDto,
    @Query('live') live?: string,
  ) {
    await assertChatAccess(this.prisma, userId, chatId, 'write');
    const except =
      typeof live === 'string' && /^[0-9a-f-]{36}$/i.test(live) ? live : null;
    return this.research.propose(userId, chatId, body, except);
  }

  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @Post('chats/:id/research/:messageId/approve')
  async approve(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) chatId: string,
    @Param('messageId', ParseUUIDPipe) messageId: string,
    @Body() body: ApproveResearchDto,
  ) {
    await assertChatAccess(this.prisma, userId, chatId, 'write');
    return this.research.approve(userId, chatId, messageId, body);
  }

  @Post('chats/:id/research/:messageId/cancel')
  async cancel(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) chatId: string,
    @Param('messageId', ParseUUIDPipe) messageId: string,
  ) {
    await assertChatAccess(this.prisma, userId, chatId, 'write');
    return this.research.cancel(userId, chatId, messageId);
  }

  @Post('chats/:id/research/:messageId/stop')
  async stop(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) chatId: string,
    @Param('messageId', ParseUUIDPipe) messageId: string,
    @Body() body: StopResearchDto,
  ) {
    await assertChatAccess(this.prisma, userId, chatId, 'write');
    return this.research.stop(userId, chatId, messageId, body.write === true);
  }

  @Get('chats/:id/research/:messageId')
  async get(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) chatId: string,
    @Param('messageId', ParseUUIDPipe) messageId: string,
  ) {
    await assertChatAccess(this.prisma, userId, chatId, 'read');
    return this.research.get(chatId, messageId);
  }
}
