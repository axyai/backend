import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { ChatParticipantsService } from './chat-participants.service';
import type { CollaborationInviteService } from '../modules/collaboration/collaboration-invite.service';
import type { LiveEvents } from '../yjs/live-events.service';
import type { PlanLimitsService } from '../common/plan-limits.service';
import { InviteChatParticipantDto } from './dto/invite-chat-participant.dto';
import { CreateChatParticipantDto } from './dto/create-chat-participant.dto';
import {
  firstArg,
  ids,
  pipeBody,
  world,
} from '../common/access/fake-prisma.testing-spec';

describe('chat participants', () => {
  let mocks: ReturnType<typeof world>['mocks'];
  let service: ChatParticipantsService;
  let createInvite: jest.Mock;

  beforeEach(() => {
    const w = world();
    mocks = w.mocks;
    createInvite = jest.fn().mockResolvedValue({ invite: {}, token: 't' });
    service = new ChatParticipantsService(
      w.prisma,
      {
        createInvite,
        listInvites: jest.fn(),
      } as unknown as CollaborationInviteService,
      { chat: jest.fn(), recheck: jest.fn() } as unknown as LiveEvents,
      // The plan check is tested in common/plan-limits.spec.ts; here every owner's plan allows sharing.
      { assertEntitled: jest.fn() } as unknown as PlanLimitsService,
    );
    mocks.chatParticipant.findUnique.mockImplementation(
      (args: { where: { id: string } }) =>
        Promise.resolve(
          args.where.id === 'cp-participant'
            ? {
                id: 'cp-participant',
                chat_id: ids.chat,
                user_id: ids.participant,
              }
            : null,
        ),
    );
  });

  it('lists participants only for people in the chat', async () => {
    await expect(
      service.findAll(ids.stranger, ids.chat),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(mocks.chatParticipant.findMany).not.toHaveBeenCalled();
    await service.findAll(ids.participant, ids.chat);
    expect(mocks.chatParticipant.findMany).toHaveBeenCalled();
  });

  it("lets only the chat's owner invite", async () => {
    await expect(
      service.invite(ids.stranger, {
        chat_id: ids.chat,
        email: 'a@example.org',
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      service.invite(ids.participant, {
        chat_id: ids.chat,
        email: 'a@example.org',
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(createInvite).not.toHaveBeenCalled();
    await service.invite(ids.owner, {
      chat_id: ids.chat,
      email: 'a@example.org',
    });
    expect(createInvite).toHaveBeenCalledTimes(1);
    expect(firstArg<object>(createInvite)).not.toHaveProperty('frontendUrl');
  });

  it('keeps cancelExisting and drops invited_by from the invite body', async () => {
    const dto = await pipeBody(InviteChatParticipantDto, {
      chat_id: ids.chat,
      email: 'a@example.org',
      cancelExisting: true,
      invited_by: ids.stranger,
    });
    expect(dto).toEqual({
      chat_id: ids.chat,
      email: 'a@example.org',
      cancelExisting: true,
    });
  });

  it('lets only the owner add someone directly', async () => {
    const dto = await pipeBody(CreateChatParticipantDto, {
      chat_id: ids.chat,
      user_id: ids.viewer,
      requested_by: ids.owner,
    });
    expect(dto).not.toHaveProperty('requested_by');
    await expect(
      service.create(ids.participant, dto.chat_id, dto.user_id),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(mocks.chatParticipant.create).not.toHaveBeenCalled();
  });

  it('lets the owner remove someone and anyone leave, and refuses everyone else', async () => {
    await expect(
      service.remove('cp-participant', ids.stranger),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(mocks.chatParticipant.delete).not.toHaveBeenCalled();
    await service.remove('cp-participant', ids.participant);
    await service.remove('cp-participant', ids.owner);
    expect(mocks.chatParticipant.delete).toHaveBeenCalledTimes(2);
  });
});
