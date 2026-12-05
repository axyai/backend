import {
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { PlanLimitsService } from '../common/plan-limits.service';
import { PrismaService } from '../prisma/prisma.service';
import { InviteChatParticipantDto } from './dto/invite-chat-participant.dto';
import { CollaborationInviteService } from '../modules/collaboration/collaboration-invite.service';
import { LiveEvents } from '../yjs/live-events.service';
import { NotificationTriggers } from '../notifications/notification-triggers.service';
import {
  assertChatAccess,
  chatAccessAllows,
  getChatAccess,
} from '../common/access/chat-access';

const PARTICIPANT_NOT_FOUND =
  'That participant does not exist, or you do not have access to their chat.';

@Injectable()
export class ChatParticipantsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly inviteService: CollaborationInviteService,
    private readonly live: LiveEvents,
    @Optional() plans?: PlanLimitsService,
    /** Tells people they were added to a chat or removed from it (notifications/). */
    @Optional() private readonly notify?: NotificationTriggers,
  ) {
    this.plans = plans ?? new PlanLimitsService(prisma);
  }

  /** Sharing a chat with people comes with the chat owner's plan (Ultra, Enterprise); only the owner adds or invites, so it is their plan that is checked. */
  private readonly plans: PlanLimitsService;

  /** Adds an existing account directly, without an invitation. Chats have no roles, so only the chat's owner may do this; everyone else invites. */
  async create(requestedBy: string, chatId: string, userId: string) {
    await assertChatAccess(this.prisma, requestedBy, chatId, 'own');
    await this.plans.assertEntitled(requestedBy, 'collaboration', {
      action: 'Upgrade to share this chat.',
    });
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true },
    });
    if (!user) {
      throw new NotFoundException('That person does not have an account.');
    }
    return this.addParticipant(chatId, userId, requestedBy);
  }

  /** Writes the participant row. Callers have already decided the person may join. */
  private async addParticipant(
    chatId: string,
    userId: string,
    actorId: string,
  ) {
    const existingParticipant = await this.prisma.chatParticipant.findFirst({
      where: { chat_id: chatId, user_id: userId },
    });
    if (existingParticipant) {
      return existingParticipant;
    }

    const participant = await this.prisma.chatParticipant.create({
      data: { chat_id: chatId, user_id: userId },
      include: {
        user: {
          select: {
            id: true,
            full_name: true,
            username: true,
            avatar_url: true,
          },
        },
      },
    });

    this.live.chat(chatId, { type: 'participants.changed' });
    void this.notify?.chatAdded({ chatId, userId, actorId });

    await this.prisma.chat.update({
      where: { id: chatId },
      data: { last_active_at: new Date() },
    });

    return participant;
  }

  async findAll(requestedBy: string, chatId: string) {
    await assertChatAccess(this.prisma, requestedBy, chatId, 'read');
    return this.prisma.chatParticipant.findMany({
      where: { chat_id: chatId },
      include: {
        user: {
          select: {
            id: true,
            username: true,
            full_name: true,
            avatar_url: true,
          },
        },
      },
      orderBy: { joined_at: 'asc' },
    });
  }

  async invite(invitedBy: string, dto: InviteChatParticipantDto) {
    await assertChatAccess(this.prisma, invitedBy, dto.chat_id, 'invite');
    await this.plans.assertEntitled(invitedBy, 'collaboration', {
      action: 'Upgrade to share this chat.',
    });
    return this.inviteService.createInvite({
      resourceType: 'chat',
      resourceId: dto.chat_id,
      email: dto.email,
      invitedBy,
      metadata: dto.message ? { message: dto.message } : undefined,
      cancelExisting: dto.cancelExisting,
    });
  }

  /** The person who sent the invitation must still be able to invite when it is accepted. */
  async acceptInvite(userId: string, token: string) {
    const invite = await this.inviteService.acceptInvite(
      token,
      userId,
      'chat',
      async (pending) => {
        const inviter = await getChatAccess(
          this.prisma,
          pending.invited_by,
          pending.resource_id,
        );
        if (!inviter) {
          throw new NotFoundException('That chat no longer exists.');
        }
        if (!chatAccessAllows(inviter, 'invite')) {
          throw new ForbiddenException(
            'The person who invited you has left this chat. Ask someone in it for a new invitation.',
          );
        }
      },
    );

    await this.addParticipant(invite.resource_id, userId, invite.invited_by);
    return invite;
  }

  /** The chat's owner may remove anyone; anyone may remove themself, which is leaving. */
  async remove(id: string, requestedBy: string) {
    const participant = await this.prisma.chatParticipant.findUnique({
      where: { id },
    });
    if (!participant) {
      throw new NotFoundException(PARTICIPANT_NOT_FOUND);
    }

    if (participant.user_id !== requestedBy) {
      const access = await getChatAccess(
        this.prisma,
        requestedBy,
        participant.chat_id,
      );
      if (!chatAccessAllows(access, 'read')) {
        throw new NotFoundException(PARTICIPANT_NOT_FOUND);
      }
      if (!chatAccessAllows(access, 'own')) {
        throw new ForbiddenException(
          "Only the chat's owner can remove other participants.",
        );
      }
    }

    await this.prisma.chatParticipant.delete({ where: { id } });
    if (participant.user_id !== requestedBy) {
      // trash: the title of a chat someone was removed from, read after the owner's access check.
      const chat = await this.prisma.chat.findUnique({
        where: { id: participant.chat_id },
        select: { title: true },
      });
      void this.notify?.chatRemoved({
        chatId: participant.chat_id,
        chatTitle: chat?.title ?? 'a chat',
        userId: participant.user_id,
        actorId: requestedBy,
      });
    }

    // The removed person's open connections to the chat are checked again at once and closed.
    this.live.recheck({ chatId: participant.chat_id });
    this.live.chat(participant.chat_id, { type: 'participants.changed' });

    return { success: true };
  }

  async listInvites(chatId: string, requestedBy: string) {
    await assertChatAccess(this.prisma, requestedBy, chatId, 'invite');
    return this.inviteService.listInvites('chat', chatId);
  }
}
