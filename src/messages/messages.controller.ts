import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Optional,
  Query,
} from '@nestjs/common';
import { MessagesService } from './messages.service';
import { CreateMessageDto } from './dto/create-message.dto';
import { UpdateMessageDto } from './dto/update-message.dto';
import { ListMessagesQuery } from './dto/list-messages.query';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { PrismaService } from '../prisma/prisma.service';
import {
  assertChatAccess,
  assertMessageAccess,
  MESSAGE_NOT_FOUND,
} from '../common/access/chat-access';
import { LiveEvents } from '../yjs/live-events.service';

@Controller('messages')
export class MessagesController {
  constructor(
    private readonly messagesService: MessagesService,
    private readonly prisma: PrismaService,
    /** Tells everyone in the chat about a new, edited, or deleted message. */
    @Optional() private readonly live?: LiveEvents,
  ) {}

  @Post()
  async create(
    @CurrentUser('id') userId: string,
    @Body() dto: CreateMessageDto,
  ) {
    await assertChatAccess(this.prisma, userId, dto.chat_id, 'write');
    const message = await this.messagesService.create({
      chatId: dto.chat_id,
      userId,
      content: dto.content,
      role: dto.role ?? 'user',
      hasFiles: dto.has_files,
      hasPanelReferences: dto.has_panel_references,
    });
    this.live?.message(dto.chat_id, message.id, 'message.created');
    return message;
  }

  @Get()
  async findAll(
    @CurrentUser('id') userId: string,
    @Query() query: ListMessagesQuery,
  ) {
    await assertChatAccess(this.prisma, userId, query.chatId, 'read');
    if (query.limit || query.before || query.after) {
      return this.messagesService.findPaginated(query.chatId, {
        limit: query.limit ?? 20,
        before: query.before,
        after: query.after,
      });
    }
    return this.messagesService.findAll(query.chatId);
  }

  @Get(':id')
  async findOne(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    await assertMessageAccess(this.prisma, userId, id, 'read');
    const message = await this.messagesService.findOne(id);
    if (!message) throw new NotFoundException(MESSAGE_NOT_FOUND);
    return message;
  }

  @Patch(':id')
  async update(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateMessageDto,
  ) {
    const { row, access } = await assertMessageAccess(
      this.prisma,
      userId,
      id,
      'write',
    );
    // A reply is the server's record of what a model said, with the sources it cites: nobody edits it from the page.
    if (row.role !== 'user')
      throw new ForbiddenException(
        'A reply cannot be edited. Ask again to get another answer.',
      );
    // Only the author edits a message; the chat's owner may also edit one that has no author, which only older messages lack.
    const mayEdit =
      row.user_id === userId || (row.user_id === null && access.isOwner);
    if (!mayEdit) {
      throw new ForbiddenException('You can only edit messages you wrote.');
    }
    const updated = await this.messagesService.updateContent(id, dto.content);
    this.live?.message(row.chat_id, id, 'message.updated');
    return updated;
  }

  @Delete(':id')
  async remove(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    const { row, access } = await assertMessageAccess(
      this.prisma,
      userId,
      id,
      'write',
    );
    if (row.user_id !== userId && !access.isOwner) {
      throw new ForbiddenException(
        'You can only delete messages you wrote, unless you own the chat.',
      );
    }
    const removed = await this.messagesService.remove(id, userId);
    for (const gone of removed.removed_ids)
      this.live?.messageDeleted(row.chat_id, gone);
    return removed;
  }

  /** Puts a deleted message back (Undo): whoever deleted it, or the chat's owner. An author cannot put back what the owner took out of the chat; a row deleted before the deleter was recorded goes back for its author. Answers `{ messages }`, the rows put back, and tells everyone in the chat. */
  @Post(':id/restore')
  @HttpCode(HttpStatus.OK)
  async restore(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    const { row, access } = await assertMessageAccess(
      this.prisma,
      userId,
      id,
      'write',
      true,
    );
    const mayRestore =
      access.isOwner ||
      row.deleted_by === userId ||
      (row.deleted_by === null && row.user_id === userId);
    if (!mayRestore) {
      throw new ForbiddenException(
        'You can only put back messages you deleted, unless you own the chat.',
      );
    }
    const messages = await this.messagesService.restore(id);
    this.live?.chat(row.chat_id, { type: 'message.restored', messages });
    return { messages };
  }
}
