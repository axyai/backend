/**
 * The one place that answers "may this person read, change, invite to, manage the members of, or own this project". A project's owner is `projects.created_by`; everyone else needs an active row in `project_members`, whose `role` is viewer, editor, or admin.
 */
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import type { PrismaService } from '../../prisma/prisma.service';
import { inTrash } from './trash';

export const PROJECT_MEMBER_ROLES = ['viewer', 'editor', 'admin'] as const;
export type ProjectMemberRole = (typeof PROJECT_MEMBER_ROLES)[number];
export type ProjectRole = ProjectMemberRole | 'owner';

export const PROJECT_MEMBER_STATUSES = ['active', 'inactive'] as const;
export type ProjectMemberStatus = (typeof PROJECT_MEMBER_STATUSES)[number];

export type ProjectAction =
  'read' | 'write' | 'invite' | 'manage_members' | 'own';

const RANK: Record<ProjectRole, number> = {
  viewer: 1,
  editor: 2,
  admin: 3,
  owner: 4,
};

/** The lowest role that may take each action. Inviting is for the owner and admins, and never to a role above the inviter's own. */
const LOWEST_ROLE: Record<ProjectAction, ProjectRole> = {
  read: 'viewer',
  write: 'editor',
  invite: 'admin',
  manage_members: 'admin',
  own: 'owner',
};

export const PROJECT_NOT_FOUND =
  'That project does not exist, or you do not have access to it.';

const REFUSED: Record<ProjectAction, string> = {
  read: PROJECT_NOT_FOUND,
  write:
    'You can view this project but not change it. Ask its owner or an admin for editor access.',
  invite: "Only the project's owner and admins can invite people to it.",
  manage_members:
    "Only the project's owner and admins can add members or change their roles.",
  own: "Only the project's owner can do that.",
};

export interface ProjectAccess {
  projectId: string;
  ownerId: string;
  /** Null when the person is neither the owner nor an active member. */
  role: ProjectRole | null;
}

export function isProjectMemberRole(
  value: unknown,
): value is ProjectMemberRole {
  return (
    typeof value === 'string' &&
    (PROJECT_MEMBER_ROLES as readonly string[]).includes(value)
  );
}

export function projectRoleRank(role: ProjectRole | null): number {
  return role ? RANK[role] : 0;
}

export function projectRoleAllows(
  role: ProjectRole | null,
  action: ProjectAction,
): boolean {
  return projectRoleRank(role) >= RANK[LOWEST_ROLE[action]];
}

/** Whether someone holding `granter` may hand out `role`: never above their own. */
export function canGrantProjectRole(
  granter: ProjectRole | null,
  role: ProjectMemberRole,
): boolean {
  return (
    projectRoleAllows(granter, 'invite') &&
    RANK[role] <= projectRoleRank(granter)
  );
}

/** Returns null when the project does not exist or is in the trash (only the trash routes reach a trashed project). A role stored in the database that is not one of the known three counts as viewer, the least it could mean. */
export async function getProjectAccess(
  prisma: PrismaService,
  userId: string,
  projectId: string,
): Promise<ProjectAccess | null> {
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: {
      id: true,
      created_by: true,
      deleted_at: true,
      members: {
        where: { user_id: userId, status: 'active' },
        select: { role: true },
      },
    },
  });
  if (!project || inTrash(project)) return null;

  let role: ProjectRole | null = null;
  if (project.created_by === userId) {
    role = 'owner';
  } else if (project.members.length > 0) {
    const stored = project.members[0].role;
    role = isProjectMemberRole(stored) ? stored : 'viewer';
  }
  return { projectId: project.id, ownerId: project.created_by, role };
}

/** Answers 404 when the project is missing or the person cannot see it, and 403 when they can see it but may not take the action. */
export async function assertProjectAccess(
  prisma: PrismaService,
  userId: string,
  projectId: string,
  action: ProjectAction,
): Promise<ProjectAccess> {
  const access = await getProjectAccess(prisma, userId, projectId);
  if (!access || !access.role) {
    throw new NotFoundException(PROJECT_NOT_FOUND);
  }
  if (!projectRoleAllows(access.role, action)) {
    throw new ForbiddenException(REFUSED[action]);
  }
  return access;
}
