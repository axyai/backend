import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { ChatsController } from './chats.controller';
import { ChatsService } from './chats.service';
import type { MessagesService } from '../messages/messages.service';
import type { WorkspaceQuotaService } from '../modules/collaboration/workspace-quota.service';
import { CreateChatDto } from './dto/create-chat.dto';
import { UpdateChatDto } from './dto/update-chat.dto';
import {
  fakePrisma,
  firstArg,
  ids,
  pipeBody,
  pipeErrors,
  world,
} from '../common/access/fake-prisma.testing-spec';

describe('chats', () => {
  let mocks: ReturnType<typeof world>['mocks'];
  let controller: ChatsController;

  beforeEach(() => {
    const w = world();
    mocks = w.mocks;
    const service = new ChatsService(w.prisma, {} as WorkspaceQuotaService);
    controller = new ChatsController(service, {} as MessagesService, w.prisma);
    mocks.chat.create.mockResolvedValue({ id: 'new-chat' });
    mocks.chat.update.mockResolvedValue({ id: ids.chat });
  });

  it('drops created_by from a new chat and makes the caller its owner', async () => {
    const dto = await pipeBody(CreateChatDto, {
      title: 'Notes',
      created_by: ids.stranger,
    });
    expect(dto).not.toHaveProperty('created_by');
    await controller.create(ids.participant, dto);
    expect(
      firstArg<{ data: { created_by: string } }>(mocks.chat.create).data
        .created_by,
    ).toBe(ids.participant);
    expect(await pipeErrors(CreateChatDto, { title: '' })).toContain(
      'Give the chat a title.',
    );
  });

  it('refuses to create a chat inside a project the caller cannot change', async () => {
    await expect(
      controller.create(ids.stranger, { title: 'x', project_id: ids.project }),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      controller.create(ids.viewer, { title: 'x', project_id: ids.project }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(mocks.chat.create).not.toHaveBeenCalled();
  });

  it('never lets an update overwrite the owner', async () => {
    const dto = await pipeBody(UpdateChatDto, {
      title: 'Renamed',
      created_by: ids.stranger,
    });
    expect(dto).toEqual({ title: 'Renamed' });
    await controller.update(ids.participant, ids.chat, dto);
    const data = firstArg<{ data: Record<string, unknown> }>(
      mocks.chat.update,
    ).data;
    expect(data.title).toBe('Renamed');
    expect(data).not.toHaveProperty('created_by');
    expect(data).not.toHaveProperty('project_id');
  });

  it('moves a chat only with the right to change the chat and both projects', async () => {
    // The participant is not a member of either project.
    await expect(
      controller.update(ids.participant, ids.chat, {
        project_id: ids.otherProject,
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
    // The owner owns the current project but cannot change the other one.
    await expect(
      controller.update(ids.owner, ids.chat, { project_id: ids.otherProject }),
    ).rejects.toBeInstanceOf(NotFoundException);
    // Someone outside the chat cannot move it at all.
    await expect(
      controller.update(ids.stranger, ids.chat, {
        project_id: ids.otherProject,
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(mocks.chat.update).not.toHaveBeenCalled();

    await controller.update(ids.owner, ids.chat, { project_id: null });
    expect(
      firstArg<{ data: { project_id: unknown } }>(mocks.chat.update).data
        .project_id,
    ).toBeNull();
  });

  it('lets only the chat’s owner move it: a project editor or admin, or a participant, cannot take it out of its project or into their own', async () => {
    // An editor may write in the chat and change the project, yet the chat is not theirs: moved into a project of their own, it would be deleted with that project.
    for (const mover of [ids.editor, ids.admin]) {
      await expect(
        controller.update(mover, ids.chat, { project_id: null }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    }
    // The stranger owns the other project and the other chat; the owner's chat is not theirs to pull in, even as a participant of it.
    await expect(
      controller.update(ids.participant, ids.chat, { project_id: null }),
    ).rejects.toBeInstanceOf(NotFoundException);
    mocks.chat.findUnique.mockResolvedValueOnce({
      id: ids.otherChat,
      created_by: ids.stranger,
      project_id: null,
      deleted_at: null,
      participants: [{ id: 'p-owner' }],
      project: null,
    });
    await expect(
      controller.update(ids.owner, ids.otherChat, { project_id: ids.project }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(mocks.chat.update).not.toHaveBeenCalled();
    // Renaming stays open to everyone who may write.
    await controller.update(ids.editor, ids.chat, { title: 'Renamed' });
    expect(mocks.chat.update).toHaveBeenCalledTimes(1);
  });

  it('lets only the owner move a chat to the trash, keeping every row and taking it out of its project', async () => {
    mocks.chat.updateMany.mockResolvedValue({ count: 1 });
    await expect(
      controller.remove(ids.participant, ids.chat),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      controller.remove(ids.stranger, ids.chat),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(mocks.chat.updateMany).not.toHaveBeenCalled();
    const moved = await controller.remove(ids.owner, ids.chat);
    expect(moved).toMatchObject({ kind: 'chat', id: ids.chat, trashed: true });
    const args = firstArg<{ data: Record<string, unknown> }>(
      mocks.chat.updateMany,
    );
    expect(args.data).toMatchObject({
      deleted_by: ids.owner,
      trashed_project_id: ids.project,
      project_id: null,
    });
    expect(mocks.chat.delete).not.toHaveBeenCalled();
    expect(mocks.chat.deleteMany).not.toHaveBeenCalled();
  });

  it('lists the people a message can name: everyone who reads the chat, each once, by name, and nobody to a stranger', async () => {
    const person = (id: string, full_name: string) => ({
      id,
      username: full_name.split(' ').at(-1)!.toLowerCase(),
      full_name,
      avatar_url: null,
    });
    const noether = person(ids.owner, 'Emmy Noether');
    const gauss = person(ids.participant, 'Carl Friedrich Gauss');
    const euler = person(ids.editor, 'Leonhard Euler');
    // The chat's own lookup, after the access check's: the owner is also the project's owner, and Gauss is both a participant and a member.
    const access = mocks.chat.findFirst.getMockImplementation();
    mocks.chat.findFirst.mockImplementation((args: { select?: object }) =>
      args.select && 'creator' in args.select
        ? Promise.resolve({
            creator: noether,
            participants: [{ user: noether }, { user: gauss }],
            project: {
              creator: noether,
              members: [{ user: gauss }, { user: euler }],
            },
          })
        : (access?.(args) as unknown),
    );
    expect(await controller.people(ids.participant, ids.chat)).toEqual([
      gauss,
      noether,
      euler,
    ]);
    const where = mocks.chat.findFirst.mock.calls
      .map((call) => (call as [{ where: Record<string, unknown> }])[0].where)
      .at(-1)!;
    expect(where).toMatchObject({ id: ids.chat, deleted_at: null });
    await expect(
      controller.people(ids.stranger, ids.chat),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it("hides another person's chat and its messages", async () => {
    await expect(
      controller.findOne(ids.participant, ids.otherChat),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      controller.getChatMessages(ids.participant, ids.otherChat),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('naming a chat with a model', () => {
  const saved = process.env.OPENROUTER_API_KEY;
  afterEach(() => {
    if (saved === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = saved;
  });

  function setup(platformOn: boolean) {
    process.env.OPENROUTER_API_KEY = 'test-key-never-sent';
    const { prisma, mocks } = fakePrisma();
    mocks.chat.findUnique.mockResolvedValue({
      id: ids.chat,
      title: 'New Chat',
      messages: [{ content: 'What is a Noether current?' }],
    });
    mocks.chat.update.mockImplementation(
      (args: { data: { title: string } }) =>
        Promise.resolve({ id: ids.chat, title: args.data.title }),
    );
    mocks.platformSetting.findUnique.mockResolvedValue(
      platformOn ? { key: 'platform_ai', value: { enabled: true } } : null,
    );
    const service = new ChatsService(prisma, {} as WorkspaceQuotaService);
    const writer = jest.fn().mockResolvedValue({
      text: 'Noether currents',
      inputTokens: 40,
      outputTokens: 3,
    });
    service.titleWriter = writer;
    return { service, mocks, writer };
  }

  it('calls no model on the platform’s key while the administrator’s switch is off', async () => {
    const { service, mocks, writer } = setup(false);
    const chat = await service.generateTitle(ids.chat, ids.owner);
    expect(writer).not.toHaveBeenCalled();
    expect(chat.title).toBe('What is a Noether current?');
    expect(mocks.aiUsage.create).not.toHaveBeenCalled();
  });

  it('records the call for the person who asked when the switch is on', async () => {
    const { service, mocks, writer } = setup(true);
    const chat = await service.generateTitle(ids.chat, ids.owner);
    expect(writer).toHaveBeenCalledTimes(1);
    expect(chat.title).toBe('Noether currents');
    expect(
      firstArg<{ data: Record<string, unknown> }>(mocks.aiUsage.create).data,
    ).toMatchObject({
      user_id: ids.owner,
      provider: 'openrouter',
      key_source: 'platform',
      input_tokens: 40,
      output_tokens: 3,
    });
  });
});
