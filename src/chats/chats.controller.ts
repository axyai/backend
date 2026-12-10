import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Optional,
  Post,
  Query,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ChatsService } from './chats.service';
import { CreateChatDto } from './dto/create-chat.dto';
import { UpdateChatDto } from './dto/update-chat.dto';
import { MessagesService } from '../messages/messages.service';
import { CreateChatMessageDto } from '../messages/dto/create-message.dto';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { PrismaService } from '../prisma/prisma.service';
import { assertChatAccess } from '../common/access/chat-access';
import { LiveEvents } from '../yjs/live-events.service';
import { TrashService } from '../trash/trash.service';

@Controller('chats')
export class ChatsController {
  constructor(
    private readonly chatsService: ChatsService,
    private readonly messagesService: MessagesService,
    private readonly prisma: PrismaService,
    @Optional() private readonly live?: LiveEvents,
    /** Deleting moves the chat to the trash (trash/trash.service.ts). */
    @Optional() trash?: TrashService,
  ) {
    this.trash = trash ?? new TrashService(prisma, undefined, live);
  }

  private readonly trash: TrashService;

  @Post()
  create(@CurrentUser('id') userId: string, @Body() dto: CreateChatDto) {
    return this.chatsService.create(userId, dto);
  }

  @Get()
  findAll(
    @CurrentUser('id') userId: string,
    @Query('includeArchived') includeArchived?: string,
  ) {
    return this.chatsService.findAll(userId, includeArchived === 'true');
  }

  @Get(':id')
  async findOne(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    await assertChatAccess(this.prisma, userId, id, 'read');
    return this.chatsService.findOne(id, userId);
  }

  @Get(':id/quota')
  async getQuota(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    await assertChatAccess(this.prisma, userId, id, 'read');
    return this.chatsService.getQuotaSnapshot(id);
  }

  /** Who a message in this chat can name with @username: everyone who can read it, as `[{ id, username, full_name, avatar_url }]`. */
  @Get(':id/people')
  async people(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    await assertChatAccess(this.prisma, userId, id, 'read');
    return this.chatsService.people(id);
  }

  @Patch(':id')
  update(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateChatDto,
  ) {
    return this.chatsService.update(id, userId, dto);
  }

  /** Moves the chat to the trash, its owner only: `{ kind: "chat", id, trashed: true, deleted_at, purge_at }`. Everyone connected to it hears `chat.trashed`, then `chat.deleted`. */
  @Delete(':id')
  remove(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.trash.moveChat(userId, id);
  }

  @Get(':id/messages')
  async getChatMessages(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    await assertChatAccess(this.prisma, userId, id, 'read');
    return this.chatsService.getChatMessages(id);
  }

  /** The browser stores both its person's messages and, after streaming a reply from /ai/chat, the assistant's reply. Either way the message is recorded under the signed-in person, who is answerable for it; system messages are refused. */
  @Post(':id/messages')
  async createMessage(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateChatMessageDto,
  ) {
    await assertChatAccess(this.prisma, userId, id, 'write');
    const message = await this.messagesService.create({
      chatId: id,
      userId,
      content: dto.content,
      role: dto.role ?? 'user',
      hasFiles: dto.has_files,
      hasPanelReferences: dto.has_panel_references,
    });
    this.live?.message(id, message.id, 'message.created');
    return message;
  }

  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  @Post(':id/generate-title')
  async generateTitle(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    await assertChatAccess(this.prisma, userId, id, 'write');
    return this.chatsService.generateTitle(id, userId);
  }

  @Post(':id/archive')
  archive(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.chatsService.archiveForUser(id, userId);
  }

  @Post(':id/unarchive')
  unarchive(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.chatsService.unarchiveForUser(id, userId);
  }
}
