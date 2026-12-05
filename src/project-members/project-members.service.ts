import {
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { PlanLimitsService } from '../common/plan-limits.service';
import { PrismaService } from '../prisma/prisma.service';
import { UpdateProjectMemberDto } from './dto/update-project-member.dto';
import { InviteProjectMemberDto } from './dto/invite-project-member.dto';
import { CollaborationInviteService } from '../modules/collaboration/collaboration-invite.service';
import { LiveEvents } from '../yjs/live-events.service';
import { NotificationTriggers } from '../notifications/notification-triggers.service';
import {
  assertProjectAccess,
  canGrantProjectRole,
  getProjectAccess,
  isProjectMemberRole,
  projectRoleAllows,
  projectRoleRank,
  type ProjectMemberRole,
} from '../common/access/project-access';

const MEMBER_NOT_FOUND =
  'That member does not exist, or you do not have access to their project.';

const ROLE_TOO_HIGH = 'You cannot give someone a role above your own.';

@Injectable()
export class ProjectMembersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly inviteService: CollaborationInviteService,
    private readonly live: LiveEvents,
    @Optional() plans?: PlanLimitsService,
    /** Tells people they were added, given a new role, or removed (notifications/). */
    @Optional() private readonly notify?: NotificationTriggers,
  ) {
    this.plans = plans ?? new PlanLimitsService(prisma);
  }

  private readonly plans: PlanLimitsService;

  /** Adding people to a project comes with its owner's plan (Max, Ultra, Enterprise): 402 `code: "plan_limit"` otherwise, naming the owner when someone else asked. */
  private async assertTeamPlan(ownerId: string, requestedBy: string) {
    let owner: string | undefined;
    if (ownerId !== requestedBy) {
      const row = await this.prisma.user.findUnique({
        where: { id: ownerId },
        select: { full_name: true },
      });
      owner = row?.full_name
        ? `This project's owner, ${row.full_name},`
        : "This project's owner";
    }
    await this.plans.assertEntitled(ownerId, 'team_members', {
      owner,
      action: 'Upgrade to add people to this project.',
    });
  }

  /** Adds an existing account directly, without an invitation. Only the owner and admins may, and never with a role above their own. */
  async create(
    requestedBy: string,
    input: { projectId: string; userId: string; role?: ProjectMemberRole },
  ) {
    const role = input.role ?? 'editor';
    const access = await assertProjectAccess(
      this.prisma,
      requestedBy,
      input.projectId,
      'manage_members',
    );
    if (!canGrantProjectRole(access.role, role)) {
      throw new ForbiddenException(ROLE_TOO_HIGH);
    }
    await this.assertTeamPlan(access.ownerId, requestedBy);
    const user = await this.prisma.user.findUnique({
      where: { id: input.userId },
      select: { id: true },
    });
    if (!user) {
      throw new NotFoundException('That person does not have an account.');
    }
    return this.addMember(input.projectId, input.userId, requestedBy, role);
  }

  /** Writes the membership row. Callers have already decided the person may join with this role. */
  private async addMember(
    projectId: string,
    userId: string,
    invitedBy: string,
    role: ProjectMemberRole,
  ) {
    const existingMember = await this.prisma.projectMember.findFirst({
      where: { project_id: projectId, user_id: userId },
    });
    if (existingMember) {
      return existingMember;
    }

    const member = await this.prisma.projectMember.create({
      data: {
        project_id: projectId,
        user_id: userId,
        invited_by: invitedBy,
        role,
        status: 'active',
      },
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
    });

    // A new member may now read the project's chats; whoever is connected to them is told the people changed.
    this.live.recheck({ projectId });
    void this.notify?.projectMember({
      projectId,
      userId,
      actorId: invitedBy,
      change: 'added',
      role,
    });

    return member;
  }

  async findAll(requestedBy: string, projectId: string) {
    await assertProjectAccess(this.prisma, requestedBy, projectId, 'read');
    return this.prisma.projectMember.findMany({
      where: { project_id: projectId },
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

  async invite(invitedBy: string, dto: InviteProjectMemberDto) {
    const role = dto.role ?? 'editor';
    const access = await assertProjectAccess(
      this.prisma,
      invitedBy,
      dto.project_id,
      'invite',
    );
    if (!canGrantProjectRole(access.role, role)) {
      throw new ForbiddenException(ROLE_TOO_HIGH);
    }
    await this.assertTeamPlan(access.ownerId, invitedBy);

    const { invite, token } = await this.inviteService.createInvite({
      resourceType: 'project',
      resourceId: dto.project_id,
      email: dto.email,
      invitedBy,
      metadata: { role },
    });

    return { invite, token };
  }

  /** The role comes from the invitation, and the inviter must still be allowed to grant it when it is accepted. */
  async acceptInvite(userId: string, token: string) {
    let role: ProjectMemberRole = 'editor';
    const invite = await this.inviteService.acceptInvite(
      token,
      userId,
      'project',
      async (pending) => {
        const metadata = pending.metadata;
        const stored =
          metadata && typeof metadata === 'object' && !Array.isArray(metadata)
            ? metadata.role
            : undefined;
        role = isProjectMemberRole(stored) ? stored : 'editor';
        const inviter = await getProjectAccess(
          this.prisma,
          pending.invited_by,
          pending.resource_id,
        );
        if (!inviter) {
          throw new NotFoundException('That project no longer exists.');
        }
        if (!canGrantProjectRole(inviter.role, role)) {
          throw new ForbiddenException(
            'The person who invited you can no longer add members to this project. Ask them, or the owner, for a new invitation.',
          );
        }
      },
    );

    await this.addMember(invite.resource_id, userId, invite.invited_by, role);
    return invite;
  }

  /** The owner may remove anyone; anyone may remove themself, which is leaving. */
  async remove(id: string, requestedBy: string) {
    const member = await this.prisma.projectMember.findUnique({
      where: { id },
    });
    if (!member) {
      throw new NotFoundException(MEMBER_NOT_FOUND);
    }

    if (member.user_id !== requestedBy) {
      const access = await getProjectAccess(
        this.prisma,
        requestedBy,
        member.project_id,
      );
      if (!access?.role) {
        throw new NotFoundException(MEMBER_NOT_FOUND);
      }
      if (access.role !== 'owner') {
        throw new ForbiddenException(
          "Only the project's owner can remove other members.",
        );
      }
    }

    await this.prisma.projectMember.delete({ where: { id } });

    // The removed member's connections to the project's chats are checked again at once and closed.
    this.live.recheck({ projectId: member.project_id });
    if (member.user_id !== requestedBy) {
      // trash: the title of a project the member was removed from, read after the owner's access check.
      const project = await this.prisma.project.findUnique({
        where: { id: member.project_id },
        select: { title: true },
      });
      void this.notify?.projectRemoved({
        projectId: member.project_id,
        projectTitle: project?.title ?? 'a project',
        userId: member.user_id,
        actorId: requestedBy,
      });
    }

    return { success: true };
  }

  async listInvites(projectId: string, requestedBy: string) {
    await assertProjectAccess(this.prisma, requestedBy, projectId, 'invite');
    return this.inviteService.listInvites('project', projectId);
  }

  /** Changes a member's role or status. Only the owner and admins may; nobody may raise their own role or grant one above their own; only the owner may change the owner's row or another admin's. */
  async update(id: string, requestedBy: string, dto: UpdateProjectMemberDto) {
    const member = await this.prisma.projectMember.findUnique({
      where: { id },
    });
    if (!member) {
      throw new NotFoundException(MEMBER_NOT_FOUND);
    }

    const access = await getProjectAccess(
      this.prisma,
      requestedBy,
      member.project_id,
    );
    if (!access?.role) {
      throw new NotFoundException(MEMBER_NOT_FOUND);
    }
    if (!projectRoleAllows(access.role, 'manage_members')) {
      throw new ForbiddenException(
        "Only the project's owner and admins can change members.",
      );
    }

    const callerIsOwner = access.role === 'owner';
    const targetIsSelf = member.user_id === requestedBy;
    if (member.user_id === access.ownerId && !callerIsOwner) {
      throw new ForbiddenException(
        "Only the project's owner can change the owner's membership.",
      );
    }
    if (member.role === 'admin' && !callerIsOwner && !targetIsSelf) {
      throw new ForbiddenException(
        "Only the project's owner can change another admin.",
      );
    }

    if (dto.role) {
      if (!canGrantProjectRole(access.role, dto.role)) {
        throw new ForbiddenException(ROLE_TOO_HIGH);
      }
      const current = isProjectMemberRole(member.role) ? member.role : 'viewer';
      if (
        targetIsSelf &&
        projectRoleRank(dto.role) > projectRoleRank(current)
      ) {
        throw new ForbiddenException('You cannot raise your own role.');
      }
    }

    const updated = await this.prisma.projectMember.update({
      where: { id },
      data: {
        ...(dto.role ? { role: dto.role } : {}),
        ...(dto.status ? { status: dto.status } : {}),
      },
    });
    // A new role or status changes what this person may do in the project's chats, at once on their open connections.
    this.live.recheck({ projectId: member.project_id });
    if (dto.role && dto.role !== member.role)
      void this.notify?.projectMember({
        projectId: member.project_id,
        userId: member.user_id,
        actorId: requestedBy,
        change: 'role_changed',
        role: dto.role,
      });
    return updated;
  }
}
