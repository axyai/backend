import { MESSAGE_IMAGES_INCLUDE } from '../ai/chat-images';
import { StorageService } from '../modules/storage/storage.service';
import {
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { SOURCES_INCLUDE } from '../ai/sources';
import { PANEL_REFERENCES_INCLUDE } from '../ai/panel-context';
import { NotificationTriggers } from '../notifications/notification-triggers.service';
import { LIVE_MESSAGE, purgeAt, purgeCutoff } from '../common/access/trash';
import { MESSAGE_NOT_FOUND } from '../common/access/chat-access';

const AUTHOR = {
  select: {
    id: true,
    username: true,
    full_name: true,
    avatar_url: true,
  },
} as const;

export interface NewMessage {
  chatId: string;
  /** The signed-in person who stored the message, whatever its role. */
  userId: string;
  content: string;
  role: 'user' | 'assistant';
  hasFiles?: boolean;
  hasPanelReferences?: boolean;
}

/** Deletes for good the messages deleted longer ago than the trash keeps things, a batch at a time; their sources and references go with them. The trash's purge job runs it every hour (trash/trash-purge.service.ts). */
export async function purgeDeletedMessages(
  prisma: PrismaService,
  limit = 500,
  now = new Date(),
): Promise<number> {
  const cutoff = purgeCutoff(now);
  const due = await prisma.message.findMany({
    where: { deleted_at: { lt: cutoff } },
    select: { id: true },
    orderBy: { deleted_at: 'asc' },
    take: limit,
  });
  if (!due?.length) return 0;
  const { count } = await prisma.message.deleteMany({
    where: { id: { in: due.map((m) => m.id) }, deleted_at: { lt: cutoff } },
  });
  return count;
}

@Injectable()
export class MessagesService {
  constructor(
    private prisma: PrismaService,
    /** Tells the chat's other people about a person's message (notifications/). */
    @Optional() private readonly notify?: NotificationTriggers,
    /** Signs the addresses of a question's images (withImages); without a bucket, none are shown. */
    @Optional() private readonly storage?: StorageService,
  ) {}

  async create(input: NewMessage) {
    const message = await this.prisma.message.create({
      data: {
        chat_id: input.chatId,
        user_id: input.userId,
        content: input.content,
        role: input.role,
        has_files: input.hasFiles ?? false,
        has_panel_references: input.hasPanelReferences ?? false,
      },
      include: {
        user: AUTHOR,
        sources: SOURCES_INCLUDE,
        panel_references: PANEL_REFERENCES_INCLUDE,
        message_files: MESSAGE_IMAGES_INCLUDE,
      },
    });

    await this.prisma.chat.update({
      where: { id: input.chatId },
      data: {
        last_active_at: new Date(),
        total_messages_count: { increment: 1 },
        ...(input.role === 'user'
          ? { user_messages_count: { increment: 1 } }
          : { assistant_messages_count: { increment: 1 } }),
      },
    });

    if (input.role === 'user')
      void this.notify?.messageSent({
        chatId: input.chatId,
        messageId: message.id,
        actorId: input.userId,
        content: input.content,
      });

    return message;
  }

  async findAll(chatId: string) {
    return this.withImages(
      await this.withDeletedReplies(
        await this.prisma.message.findMany({
          where: { chat_id: chatId, ...LIVE_MESSAGE },
          include: {
            user: AUTHOR,
            sources: SOURCES_INCLUDE,
            panel_references: PANEL_REFERENCES_INCLUDE,
            message_files: MESSAGE_IMAGES_INCLUDE,
          },
          orderBy: { created_at: 'asc' },
        }),
      ),
    );
  }

  /** Each message's images (a question's, ai/chat-images.ts) as `images`, in order, each with an address the browser can show for an hour; without a bucket, none. */
  private async withImages<
    T extends {
      message_files?: { file: { id: string; type: string; url: string } }[];
    },
  >(
    rows: T[],
  ): Promise<
    Array<
      Omit<T, 'message_files'> & {
        images: { id: string; type: string; url: string }[];
      }
    >
  > {
    return Promise.all(
      rows.map(async ({ message_files, ...row }) => {
        const images: { id: string; type: string; url: string }[] = [];
        if (this.storage)
          for (const entry of message_files ?? []) {
            if (!entry.file.type.startsWith('image/')) continue;
            try {
              images.push({
                id: entry.file.id,
                type: entry.file.type,
                url: await this.storage.generatePresignedViewUrl(
                  entry.file.url,
                ),
              });
            } catch {
              // An image whose address cannot be made is left out of the page; the message stands.
            }
          }
        return { ...row, images };
      }),
    );
  }

  /** Marks each question whose reply was deleted (`reply_deleted`), so a page can tell a question left standing on purpose from one whose reply was never stored. */
  private async withDeletedReplies<T extends { id: string; role: string }>(
    rows: T[],
  ): Promise<Array<T & { reply_deleted: boolean }>> {
    const questions = rows.filter((r) => r.role === 'user').map((r) => r.id);
    const deleted = questions.length
      ? await this.prisma.message.findMany({
          where: {
            parent_message_id: { in: questions },
            deleted_at: { not: null },
          },
          select: { parent_message_id: true },
          distinct: ['parent_message_id'],
        })
      : [];
    const marked = new Set((deleted ?? []).map((r) => r.parent_message_id));
    return rows.map((row) => ({ ...row, reply_deleted: marked.has(row.id) }));
  }

  async findOne(id: string) {
    return this.prisma.message.findFirst({
      where: { id, ...LIVE_MESSAGE },
      include: {
        user: AUTHOR,
        sources: SOURCES_INCLUDE,
        panel_references: PANEL_REFERENCES_INCLUDE,
        message_files: MESSAGE_IMAGES_INCLUDE,
      },
    });
  }

  /** Changes a message's text. A research run whose monthly count is still held (it is running, or was left running by a server that stopped) is the server's to write until it ends: what it gives back is worked out from that text. */
  async updateContent(id: string, content: string) {
    await this.refuseHeldRun([id], 'edit its message');
    // deleted: the route's assertMessageAccess refused a deleted message just before.
    return this.prisma.message.update({
      where: { id },
      data: { content, is_edited: true, updated_at: new Date() },
    });
  }

  /** A research run that has not ended is the server's to write, so it is neither edited nor deleted until it is stopped. */
  private async refuseHeldRun(ids: string[], what: string) {
    const held = await this.prisma.message.findFirst({
      where: {
        id: { in: ids },
        ...LIVE_MESSAGE,
        research_counted: { not: null },
      },
      select: { id: true },
    });
    if (held)
      throw new ConflictException(
        `This research run has not ended. Stop it, then ${what}.`,
      );
  }

  /** Deletes a message: it leaves the thread for everyone at once and its row is kept for 30 days, so it can be put back (`restore`). A question takes its replies with it (every version: a reply's parent is its question), all stamped with the same moment, so no page is ever left showing an answer to nothing; a reply is deleted alone, and its other versions stay. The chat's counts and the month's plan usage stay as they are: the messages were sent. Answers the row with the ids of everything removed. */
  async remove(id: string, by: string) {
    const replies = await this.prisma.message.findMany({
      where: { parent_message_id: id, ...LIVE_MESSAGE },
      select: { id: true },
    });
    const ids = [...replies.map((r) => r.id), id];
    await this.refuseHeldRun(ids, 'delete it');
    const at = new Date();
    const { count } = await this.prisma.message.updateMany({
      where: { id: { in: ids }, ...LIVE_MESSAGE },
      data: { deleted_at: at, deleted_by: by },
    });
    if (count === 0) throw new NotFoundException(MESSAGE_NOT_FOUND);
    // deleted: reads back the row just deleted, for the answer.
    const removed = await this.prisma.message.findUnique({ where: { id } });
    return {
      ...removed,
      removed_ids: ids,
      deleted_at: at,
      purge_at: purgeAt(at),
    };
  }

  /** Puts a deleted message back where it was, with the replies deleted with it (those stamped with the same moment; a reply deleted on its own earlier stays deleted). A reply whose question is deleted cannot come back alone: the question is put back first. Answers the rows as the thread lists them, oldest first. */
  async restore(id: string) {
    // deleted: putting a message back reads the deleted row on purpose, after the route's access check.
    const row = await this.prisma.message.findUnique({
      where: { id },
      select: { id: true, deleted_at: true, parent_message_id: true },
    });
    if (!row?.deleted_at) throw new NotFoundException(MESSAGE_NOT_FOUND);
    if (row.parent_message_id) {
      // deleted: looks for the question whether or not it is deleted.
      const question = await this.prisma.message.findUnique({
        where: { id: row.parent_message_id },
        select: { deleted_at: true },
      });
      if (question?.deleted_at)
        throw new ConflictException(
          'The question this reply answers is deleted. Put the question back first.',
        );
    }
    const where = {
      deleted_at: row.deleted_at,
      OR: [{ id }, { parent_message_id: id }],
    };
    // deleted: finds the deleted rows that are about to be put back.
    const back = await this.prisma.message.findMany({
      where,
      select: { id: true },
    });
    await this.prisma.message.updateMany({
      where,
      data: { deleted_at: null, deleted_by: null },
    });
    return this.withDeletedReplies(
      await this.prisma.message.findMany({
        where: { id: { in: back.map((m) => m.id) }, ...LIVE_MESSAGE },
        include: {
          user: AUTHOR,
          sources: SOURCES_INCLUDE,
          panel_references: PANEL_REFERENCES_INCLUDE,
          message_files: MESSAGE_IMAGES_INCLUDE,
        },
        orderBy: { created_at: 'asc' },
      }),
    );
  }

  /** Deletes for good the messages deleted longer ago than the trash keeps things (see purgeDeletedMessages). */
  purgeDeleted(limit = 500, now = new Date()): Promise<number> {
    return purgeDeletedMessages(this.prisma, limit, now);
  }

  /** Cursors are message ids, looked up only inside the same chat so a cursor cannot reveal anything about another chat. */
  async findPaginated(
    chatId: string,
    options: { limit: number; before?: string; after?: string },
  ) {
    const cursorTime = async (id?: string) => {
      if (!id) return undefined;
      // deleted: a cursor is only a moment in the chat, so a page keeps its place when the message it was read from has since been deleted.
      const row = await this.prisma.message.findFirst({
        where: { id, chat_id: chatId },
        select: { created_at: true },
      });
      return row?.created_at;
    };
    const beforeTimestamp = await cursorTime(options.before);
    const afterTimestamp = await cursorTime(options.after);

    const useForwardPagination = Boolean(afterTimestamp && !beforeTimestamp);
    const where: Prisma.MessageWhereInput = {
      chat_id: chatId,
      ...LIVE_MESSAGE,
    };

    if (beforeTimestamp || afterTimestamp) {
      where.created_at = {
        ...(beforeTimestamp ? { lt: beforeTimestamp } : {}),
        ...(afterTimestamp ? { gt: afterTimestamp } : {}),
      };
    }

    // deleted: `where` starts from LIVE_MESSAGE above.
    const messages = await this.prisma.message.findMany({
      where,
      include: {
        user: AUTHOR,
        sources: SOURCES_INCLUDE,
        panel_references: PANEL_REFERENCES_INCLUDE,
        message_files: MESSAGE_IMAGES_INCLUDE,
      },
      orderBy: { created_at: useForwardPagination ? 'asc' : 'desc' },
      take: options.limit,
    });

    return this.withImages(
      await this.withDeletedReplies(
        useForwardPagination ? messages : messages.reverse(),
      ),
    );
  }
}
