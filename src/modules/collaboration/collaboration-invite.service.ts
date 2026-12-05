import {
  Injectable,
  BadRequestException,
  NotFoundException,
  ForbiddenException,
  Logger,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { randomBytes, createHash } from 'crypto';
import { CollaborationEmailService } from './collaboration-email.service';
import { siteUrls } from '../../common/site';
import type { WorkspaceInvite } from '../../../generated/prisma/client';
import { NotificationTriggers } from '../../notifications/notification-triggers.service';

export type ResourceType = 'chat' | 'project';

/** The address an invitation opens. It is always on the site's own address, never on one taken from the request, so nobody can make Axya mail a live token that points at another site. */
export function inviteLink(token: string): string {
  return `${siteUrls().frontend}/invite?token=${encodeURIComponent(token)}`;
}

interface CreateInviteOptions {
  resourceType: ResourceType;
  resourceId: string;
  email: string;
  invitedBy: string;
  expiresInHours?: number;
  metadata?: Record<string, unknown>;
  cancelExisting?: boolean;
  sendEmail?: boolean;
}

@Injectable()
export class CollaborationInviteService {
  private readonly logger = new Logger(CollaborationInviteService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly emailService: CollaborationEmailService,
    /** Tells an invited person who already has an account, in the app (notifications/). */
    @Optional() private readonly notify?: NotificationTriggers,
  ) {}

  async createInvite({
    resourceType,
    resourceId,
    email,
    invitedBy,
    expiresInHours = 168,
    metadata,
    cancelExisting = false,
    sendEmail = true,
  }: CreateInviteOptions) {
    const normalizedEmail = email.trim().toLowerCase();

    const existingInvite = await this.prisma.workspaceInvite.findFirst({
      where: {
        resource_type: resourceType,
        resource_id: resourceId,
        email: normalizedEmail,
        status: 'pending',
      },
    });

    if (existingInvite) {
      if (!cancelExisting) {
        return {
          existingInvite,
          hasExisting: true,
        };
      }

      // Cancel the existing invite
      await this.prisma.workspaceInvite.update({
        where: { id: existingInvite.id },
        data: { status: 'cancelled' },
      });
    }

    const token = randomBytes(24).toString('hex');
    const tokenHash = this.hashToken(token);

    const invite = await this.prisma.workspaceInvite.create({
      data: {
        resource_type: resourceType,
        resource_id: resourceId,
        email: normalizedEmail,
        invited_by: invitedBy,
        token_hash: tokenHash,
        expires_at: new Date(Date.now() + expiresInHours * 60 * 60 * 1000),
        metadata: metadata as any,
      },
    });

    // Send email notification if enabled
    if (sendEmail) {
      try {
        const inviter = await this.prisma.user.findUnique({
          where: { id: invitedBy },
          select: { full_name: true, username: true },
        });

        const inviterName =
          inviter?.full_name || inviter?.username || 'Someone';
        const inviteUrl = inviteLink(token);

        if (resourceType === 'chat') {
          const chat = await this.prisma.chat.findUnique({
            where: { id: resourceId },
            select: { title: true },
          });

          await this.emailService.sendChatInvite({
            email: normalizedEmail,
            inviterName,
            chatTitle: chat?.title || 'Untitled Chat',
            inviteUrl,
            message: metadata?.message as string | undefined,
          });
        } else if (resourceType === 'project') {
          const project = await this.prisma.project.findUnique({
            where: { id: resourceId },
            select: { title: true },
          });

          await this.emailService.sendProjectInvite({
            email: normalizedEmail,
            inviterName,
            projectTitle: project?.title || 'Untitled Project',
            inviteUrl,
            message: metadata?.message as string | undefined,
          });
        }
      } catch (error) {
        // The invitation stands even when the message fails; the inviter can share the link by hand.
        this.logger.error(
          `An invitation was created but its message failed: ${error instanceof Error ? error.message : 'unknown error'}`,
        );
      }
    }

    void this.notify?.invited({
      type: resourceType,
      resourceId,
      email: normalizedEmail,
      actorId: invitedBy,
      link: `/invite?token=${encodeURIComponent(token)}`,
    });

    return {
      invite,
      token,
      hasExisting: false,
    };
  }

  /** Accepts an invitation for the signed-in person. It must be for `resourceType`, still pending, unexpired, and sent to this person's address; `authorize` runs before the invitation is used up, so a refusal there leaves it pending. */
  async acceptInvite(
    token: string,
    userId: string,
    resourceType: ResourceType,
    authorize?: (invite: WorkspaceInvite) => Promise<void>,
  ): Promise<WorkspaceInvite> {
    const tokenHash = this.hashToken(token);

    const invite = await this.prisma.workspaceInvite.findUnique({
      where: { token_hash: tokenHash },
    });

    if (!invite || invite.resource_type !== resourceType) {
      throw new NotFoundException(
        'That invitation does not exist or has already been used.',
      );
    }

    if (invite.status !== 'pending') {
      throw new BadRequestException(
        'That invitation has already been used or cancelled. Ask for a new one.',
      );
    }

    if (invite.expires_at && invite.expires_at < new Date()) {
      throw new BadRequestException(
        'That invitation has expired. Ask for a new one.',
      );
    }

    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user || user.email.toLowerCase() !== invite.email) {
      throw new ForbiddenException(
        'That invitation was sent to a different email address. Sign in with that address to accept it.',
      );
    }

    if (authorize) {
      await authorize(invite);
    }

    return this.prisma.workspaceInvite.update({
      where: { id: invite.id },
      data: {
        status: 'accepted',
        accepted_at: new Date(),
        accepted_by: userId,
      },
    });
  }

  async cancelInvite(inviteId: string, requestedBy: string) {
    const invite = await this.prisma.workspaceInvite.findUnique({
      where: { id: inviteId },
    });

    if (!invite) {
      throw new NotFoundException('That invitation does not exist.');
    }

    if (invite.invited_by !== requestedBy) {
      throw new ForbiddenException(
        'Only the person who sent an invitation can cancel it.',
      );
    }

    return this.prisma.workspaceInvite.update({
      where: { id: inviteId },
      data: {
        status: 'cancelled',
      },
    });
  }

  async listInvites(resourceType: ResourceType, resourceId: string) {
    return this.prisma.workspaceInvite.findMany({
      where: {
        resource_type: resourceType,
        resource_id: resourceId,
        status: 'pending',
      },
      orderBy: {
        created_at: 'desc',
      },
    });
  }

  private hashToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }
}
