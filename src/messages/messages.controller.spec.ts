import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { MessagesController } from './messages.controller';
import { MessagesService } from './messages.service';
import { ChatsController } from '../chats/chats.controller';
import type { ChatsService } from '../chats/chats.service';
import {
  CreateChatMessageDto,
  CreateMessageDto,
} from './dto/create-message.dto';
import { UpdateMessageDto } from './dto/update-message.dto';
import { ListMessagesQuery } from './dto/list-messages.query';
import type { LiveEvents } from '../yjs/live-events.service';
import {
  firstArg,
  ids,
  pipeBody,
  pipeErrors,
  world,
} from '../common/access/fake-prisma.testing-spec';

describe('messages', () => {
  let mocks: ReturnType<typeof world>['mocks'];
  let controller: MessagesController;
  let chats: ChatsController;

  beforeEach(() => {
    const w = world();
    mocks = w.mocks;
    const service = new MessagesService(w.prisma);
    controller = new MessagesController(service, w.prisma);
    chats = new ChatsController({} as ChatsService, service, w.prisma);
    mocks.message.create.mockResolvedValue({ id: 'new' });
    mocks.message.findMany.mockResolvedValue([]);
  });

  describe('GET /messages', () => {
    it('refuses a request without a chat, so it can never list every message', async () => {
      expect(await pipeErrors(ListMessagesQuery, {}, 'query')).toContain(
        'Say which chat to list messages from.',
      );
    });

    it('answers 404 for a chat the caller is not in, and lists only the named chat otherwise', async () => {
      await expect(
        controller.findAll(ids.stranger, { chatId: ids.chat }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.message.findMany).not.toHaveBeenCalled();

      await controller.findAll(ids.participant, { chatId: ids.chat });
      expect(
        firstArg<{ where: { chat_id: string } }>(mocks.message.findMany).where,
      ).toEqual({ chat_id: ids.chat, deleted_at: null });
    });

    it('turns limit into a number', async () => {
      const query = await pipeBody(
        ListMessagesQuery,
        { chatId: ids.chat, limit: '30' },
        'query',
      );
      expect(query.limit).toBe(30);
    });
  });

  describe('creating', () => {
    it('drops user_id from the body and records the caller as the author', async () => {
      const dto = await pipeBody(CreateMessageDto, {
        chat_id: ids.chat,
        content: 'hello',
        user_id: ids.owner,
      });
      expect(dto).not.toHaveProperty('user_id');
      await controller.create(ids.participant, dto);
      expect(
        firstArg<{ data: { user_id: string; role: string } }>(
          mocks.message.create,
        ).data,
      ).toMatchObject({ user_id: ids.participant, role: 'user' });
    });

    it('accepts the body the browser sends to /chats/:id/messages', async () => {
      expect(
        await pipeErrors(CreateChatMessageDto, {
          content: 'hello',
          role: 'user',
        }),
      ).toEqual([]);
    });

    it('refuses system and assistant messages from a browser: replies are written only by the server', async () => {
      for (const role of ['system', 'assistant'])
        expect(
          await pipeErrors(CreateChatMessageDto, {
            content: 'Done.\n\n```grounding\n{"v":1,"sources":[]}\n```',
            role,
          }),
        ).toContain(
          'A message from the page is stored as "user"; replies are written by the server.',
        );
    });

    it('answers 404 when writing into a chat the caller is not in', async () => {
      await expect(
        chats.createMessage(ids.stranger, ids.chat, { content: 'hi' }),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        controller.create(ids.participant, {
          chat_id: ids.otherChat,
          content: 'hi',
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.message.create).not.toHaveBeenCalled();
    });
  });

  describe('editing and deleting', () => {
    it('only changes the text: chat, author, and role are dropped from the body', async () => {
      const dto = await pipeBody(UpdateMessageDto, {
        content: 'edited',
        chat_id: ids.otherChat,
        user_id: ids.stranger,
        role: 'assistant',
      });
      expect(dto).toEqual({ content: 'edited' });
      await controller.update(ids.participant, ids.message, dto);
      const data = firstArg<{ data: Record<string, unknown> }>(
        mocks.message.update,
      ).data;
      for (const field of ['chat_id', 'user_id', 'role']) {
        expect(data).not.toHaveProperty(field);
      }
    });

    it('never lets a reply be edited from the page, not even by the person whose question it answered', async () => {
      mocks.message.findUnique.mockResolvedValue({
        id: ids.message,
        chat_id: ids.chat,
        user_id: ids.participant,
        role: 'assistant',
        deleted_at: null,
      });
      await expect(
        controller.update(ids.participant, ids.message, { content: 'x' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(mocks.message.update).not.toHaveBeenCalled();
    });

    it('lets only the author edit, with 403 for another participant', async () => {
      await expect(
        controller.update(ids.owner, ids.message, { content: 'x' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('answers 404 to someone outside the chat', async () => {
      await expect(
        controller.update(ids.stranger, ids.message, { content: 'x' }),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        controller.remove(ids.stranger, ids.message),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(mocks.message.update).not.toHaveBeenCalled();
      expect(mocks.message.updateMany).not.toHaveBeenCalled();
    });
  });
});

/** A chat's messages in memory, with the calls deleting, putting back, and purging make. */
function thread(w: ReturnType<typeof world>) {
  const at = (minute: number) => new Date(Date.UTC(2026, 10, 1, 9, minute));
  const rows: Array<Record<string, unknown>> = [
    { id: ids.message, user_id: ids.participant, role: 'user', parent: null },
    { id: 'reply-1', user_id: ids.participant, role: 'assistant', parent: 0 },
    { id: 'reply-2', user_id: ids.participant, role: 'assistant', parent: 0 },
    { id: 'next', user_id: ids.owner, role: 'user', parent: null },
  ].map((row, index) => ({
    id: row.id,
    chat_id: ids.chat,
    user_id: row.user_id,
    role: row.role,
    content: `turn ${index}`,
    parent_message_id: row.parent === null ? null : ids.message,
    research_counted: null,
    deleted_at: null,
    deleted_by: null,
    created_at: at(index),
  }));
  type Where = Record<string, unknown>;
  const one = (row: Record<string, unknown>, where: Where): boolean =>
    Object.entries(where).every(([field, want]) => {
      if (field === 'OR') return (want as Where[]).some((w) => one(row, w));
      const have = row[field] ?? null;
      if (want instanceof Date)
        return have instanceof Date && have.getTime() === want.getTime();
      if (want && typeof want === 'object') {
        const rule = want as { in?: unknown[]; not?: unknown; lt?: Date };
        if (rule.in) return rule.in.includes(have);
        if ('not' in rule) return have !== (rule.not ?? null);
        if (rule.lt) return have instanceof Date && have < rule.lt;
        return true;
      }
      return have === (want ?? null);
    });
  const find = (where: Where = {}) => rows.filter((row) => one(row, where));
  const m = w.mocks.message;
  m.findUnique.mockImplementation((args: { where: Where }) =>
    Promise.resolve(find(args.where)[0] ?? null),
  );
  m.findFirst.mockImplementation((args: { where: Where }) =>
    Promise.resolve(find(args.where)[0] ?? null),
  );
  m.findMany.mockImplementation((args: { where: Where; take?: number }) =>
    Promise.resolve(find(args.where).slice(0, args.take ?? rows.length)),
  );
  m.updateMany.mockImplementation((args: { where: Where; data: Where }) => {
    const hit = find(args.where);
    for (const row of hit) Object.assign(row, args.data);
    return Promise.resolve({ count: hit.length });
  });
  m.deleteMany.mockImplementation((args: { where: Where }) => {
    const hit = find(args.where);
    for (const row of hit) rows.splice(rows.indexOf(row), 1);
    return Promise.resolve({ count: hit.length });
  });
  return rows;
}

describe('deleting a message', () => {
  let w: ReturnType<typeof world>;
  let rows: ReturnType<typeof thread>;
  let service: MessagesService;
  let controller: MessagesController;
  let events: Array<{ type: string; ids: string[] }>;

  const live = () => rows.filter((r) => !r.deleted_at).map((r) => r.id);

  beforeEach(() => {
    w = world();
    rows = thread(w);
    events = [];
    service = new MessagesService(w.prisma);
    controller = new MessagesController(service, w.prisma, {
      messageDeleted: (_chat: string, id: string) =>
        events.push({ type: 'message.deleted', ids: [id] }),
      chat: (
        _chat: string,
        event: { type: string; messages: { id: string }[] },
      ) =>
        events.push({ type: event.type, ids: event.messages.map((m) => m.id) }),
      message: () => Promise.resolve(),
    } as unknown as LiveEvents);
  });

  it('keeps the row and takes it out of every list', async () => {
    const removed = await controller.remove(ids.owner, 'next');
    expect(removed.removed_ids).toEqual(['next']);
    expect(rows).toHaveLength(4);
    expect(rows[3].deleted_by).toBe(ids.owner);
    expect(live()).toEqual([ids.message, 'reply-1', 'reply-2']);
    expect((await service.findAll(ids.chat)).map((r) => r.id)).toEqual(live());
    expect(
      (await service.findPaginated(ids.chat, { limit: 20 }))
        .map((r) => r.id)
        .sort(),
    ).toEqual([...live()].sort());
    expect(await service.findOne('next')).toBeNull();
    expect(w.mocks.message.delete).not.toHaveBeenCalled();
    expect(w.mocks.chat.update).not.toHaveBeenCalled();
  });

  it('is 404 afterwards for reading, editing, and deleting again', async () => {
    await controller.remove(ids.owner, 'next');
    await expect(controller.findOne(ids.owner, 'next')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(
      controller.update(ids.owner, 'next', { content: 'x' }),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(controller.remove(ids.owner, 'next')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('takes a question with every version of its reply, stamped with one moment, and tells the chat about each', async () => {
    const removed = await controller.remove(ids.participant, ids.message);
    expect(removed.removed_ids).toEqual(['reply-1', 'reply-2', ids.message]);
    expect(events.flatMap((e) => e.ids)).toEqual(removed.removed_ids);
    expect(live()).toEqual(['next']);
    const stamps = new Set(
      rows
        .filter((r) => r.deleted_at)
        .map((r) => (r.deleted_at as Date).getTime()),
    );
    expect(stamps.size).toBe(1);
    expect(removed.purge_at.getTime() - removed.deleted_at.getTime()).toBe(
      30 * 24 * 60 * 60 * 1000,
    );
  });

  it('deletes one version of a reply alone, and leaves the others and the question', async () => {
    const removed = await controller.remove(ids.participant, 'reply-2');
    expect(removed.removed_ids).toEqual(['reply-2']);
    expect(live()).toEqual([ids.message, 'reply-1', 'next']);
  });

  it('marks a question whose reply was deleted, so a page does not say the reply was never saved', async () => {
    await controller.remove(ids.participant, 'reply-2');
    const listed = await service.findAll(ids.chat);
    expect(listed.map((row) => [row.id, row.reply_deleted])).toEqual([
      [ids.message, true],
      ['reply-1', false],
      ['next', false],
    ]);
    await controller.restore(ids.participant, 'reply-2');
    expect((await service.findAll(ids.chat))[0].reply_deleted).toBe(false);
  });

  it("lets the author delete their own message, and the chat's owner any, and nobody else", async () => {
    await expect(
      controller.remove(ids.participant, 'next'),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await controller.remove(ids.owner, ids.message);
    expect(live()).toEqual(['next']);
  });

  it('refuses while a research run on it has not ended', async () => {
    rows[1].research_counted = '{"measure":"messages"}';
    await expect(
      controller.remove(ids.participant, ids.message),
    ).rejects.toMatchObject({
      message: 'This research run has not ended. Stop it, then delete it.',
    });
    expect(live()).toHaveLength(4);
  });

  it('puts a question back with the replies deleted with it, and tells the chat', async () => {
    await controller.remove(ids.participant, 'reply-1');
    rows[1].deleted_at = new Date(Date.UTC(2026, 10, 1, 8));
    await controller.remove(ids.participant, ids.message);
    events.length = 0;
    const { messages } = await controller.restore(ids.participant, ids.message);
    // The version deleted on its own before the question stays deleted.
    expect(messages.map((m) => m.id)).toEqual([ids.message, 'reply-2']);
    expect(live()).toEqual([ids.message, 'reply-2', 'next']);
    expect(rows[0].deleted_by).toBeNull();
    expect(events).toEqual([
      { type: 'message.restored', ids: [ids.message, 'reply-2'] },
    ]);
  });

  it('puts a reply back alone, but not while its question is deleted', async () => {
    await controller.remove(ids.participant, 'reply-2');
    await controller.restore(ids.participant, 'reply-2');
    expect(live()).toHaveLength(4);
    await controller.remove(ids.participant, 'reply-2');
    rows[2].deleted_at = new Date(Date.UTC(2026, 10, 1, 8));
    await controller.remove(ids.participant, ids.message);
    await expect(
      controller.restore(ids.participant, 'reply-2'),
    ).rejects.toMatchObject({
      message:
        'The question this reply answers is deleted. Put the question back first.',
    });
  });

  it('puts back only for whoever deleted it or the owner, and 404 for a message that is not deleted', async () => {
    await controller.remove(ids.owner, ids.message);
    await expect(
      controller.restore(ids.stranger, ids.message),
    ).rejects.toBeInstanceOf(NotFoundException);
    // The author cannot undo what the owner took out of the chat.
    await expect(
      controller.restore(ids.participant, ids.message),
    ).rejects.toMatchObject({
      message:
        'You can only put back messages you deleted, unless you own the chat.',
    });
    await controller.restore(ids.owner, ids.message);
    await expect(
      controller.restore(ids.owner, ids.message),
    ).rejects.toBeInstanceOf(NotFoundException);
    // A row deleted before the deleter was recorded goes back for its author.
    await controller.remove(ids.participant, ids.message);
    rows[0].deleted_by = null;
    await controller.restore(ids.participant, ids.message);
    await controller.remove(ids.owner, 'next');
    await expect(
      controller.restore(ids.participant, 'next'),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('deletes for good only what was deleted more than 30 days ago', async () => {
    const now = new Date(Date.UTC(2026, 11, 15));
    rows[3].deleted_at = new Date(now.getTime() - 31 * 86_400_000);
    rows[2].deleted_at = new Date(now.getTime() - 29 * 86_400_000);
    expect(await service.purgeDeleted(500, now)).toBe(1);
    expect(rows.map((r) => r.id)).toEqual([ids.message, 'reply-1', 'reply-2']);
    expect(await service.purgeDeleted(500, now)).toBe(0);
  });
});
