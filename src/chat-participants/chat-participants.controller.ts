import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ChatParticipantsService } from './chat-participants.service';
import { CreateChatParticipantDto } from './dto/create-chat-participant.dto';
import { InviteChatParticipantDto } from './dto/invite-chat-participant.dto';
import { AcceptChatInviteDto } from './dto/accept-chat-invite.dto';
import { ChatIdQuery } from './dto/chat-id.query';
import { CurrentUser } from '../auth/decorators/current-user.decorator';

@Controller('chat-participants')
export class ChatParticipantsController {
  constructor(
    private readonly chatParticipantsService: ChatParticipantsService,
  ) {}

  @Post()
  create(
    @CurrentUser('id') userId: string,
    @Body() dto: CreateChatParticipantDto,
  ) {
    return this.chatParticipantsService.create(
      userId,
      dto.chat_id,
      dto.user_id,
    );
  }

  @Get()
  findAll(@CurrentUser('id') userId: string, @Query() query: ChatIdQuery) {
    return this.chatParticipantsService.findAll(userId, query.chatId);
  }

  /** Sends mail, so it has its own tight limit. The link in the mail is built from the site's own address only. */
  @Throttle({ default: { ttl: 3_600_000, limit: 10 } })
  @Post('invite')
  invite(
    @CurrentUser('id') userId: string,
    @Body() dto: InviteChatParticipantDto,
  ) {
    return this.chatParticipantsService.invite(userId, dto);
  }

  @Get('invites')
  listInvites(@CurrentUser('id') userId: string, @Query() query: ChatIdQuery) {
    return this.chatParticipantsService.listInvites(query.chatId, userId);
  }

  @Post('accept')
  accept(@CurrentUser('id') userId: string, @Body() dto: AcceptChatInviteDto) {
    return this.chatParticipantsService.acceptInvite(userId, dto.token);
  }

  @Delete(':id')
  remove(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.chatParticipantsService.remove(id, userId);
  }
}
