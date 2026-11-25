/**
 * Who may read and change a library. A person's own library is theirs alone: anyone else is told it does not exist (404), item by item, folder by folder, and tag by tag. A project's library follows the project: every active member reads it, and editors, admins, and the owner change it (project-access.ts); a viewer who tries to change it is told so (403).
 */
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Prisma } from '../../../generated/prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import {
  assertProjectAccess,
  getProjectAccess,
  projectRoleAllows,
  type ProjectRole,
} from '../../common/access/project-access';

export type LibraryAction = 'read' | 'write';

export interface LibraryAccess {
  libraryId: string;
  userId: string | null;
  projectId: string | null;
  /** "owner" for a person's own library, else the person's project role. */
  role: ProjectRole;
  canEdit: boolean;
}

export const ITEM_NOT_FOUND =
  'That paper is not in your library, or you do not have access to it.';
export const FOLDER_NOT_FOUND =
  'That folder does not exist, or you do not have access to it.';
export const TAG_NOT_FOUND =
  'That tag does not exist, or you do not have access to it.';
export const READ_ONLY =
  "You can read this project's library but not change it. Ask its owner or an admin for editor access.";

type LibraryRow = {
  id: string;
  user_id: string | null;
  project_id: string | null;
};

/** The library row for a person or a project, made on first use. Two first requests at once (the page reads the overview and the list together) both try to make it; the one that loses reads the row the other made. */
async function ensureLibrary(
  prisma: PrismaService,
  owner: { user_id: string } | { project_id: string },
): Promise<{ id: string }> {
  const existing = await prisma.library.findUnique({
    where: owner,
    select: { id: true },
  });
  if (existing) return existing;
  try {
    return await prisma.library.create({ data: owner, select: { id: true } });
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    ) {
      const made = await prisma.library.findUnique({
        where: owner,
        select: { id: true },
      });
      if (made) return made;
    }
    throw error;
  }
}

/** The library a request names: the person's own when no project is given, else the project's. Made on first use. */
export async function openLibrary(
  prisma: PrismaService,
  userId: string,
  projectId: string | null | undefined,
  action: LibraryAction,
): Promise<LibraryAccess> {
  if (!projectId) {
    const library = await ensureLibrary(prisma, { user_id: userId });
    return {
      libraryId: library.id,
      userId,
      projectId: null,
      role: 'owner',
      canEdit: true,
    };
  }
  const access = await assertProjectAccess(prisma, userId, projectId, action);
  const library = await ensureLibrary(prisma, { project_id: projectId });
  return {
    libraryId: library.id,
    userId: null,
    projectId,
    role: access.role!,
    canEdit: projectRoleAllows(access.role, 'write'),
  };
}

/** The access a person has to a library a row belongs to; `notFound` is the sentence for a row they may not see. */
export async function accessToLibrary(
  prisma: PrismaService,
  userId: string,
  library: LibraryRow,
  action: LibraryAction,
  notFound: string,
): Promise<LibraryAccess> {
  if (library.user_id) {
    if (library.user_id !== userId) throw new NotFoundException(notFound);
    return {
      libraryId: library.id,
      userId,
      projectId: null,
      role: 'owner',
      canEdit: true,
    };
  }
  if (!library.project_id) throw new NotFoundException(notFound);
  const access = await getProjectAccess(prisma, userId, library.project_id);
  if (!access?.role) throw new NotFoundException(notFound);
  const canEdit = projectRoleAllows(access.role, 'write');
  if (action === 'write' && !canEdit) throw new ForbiddenException(READ_ONLY);
  return {
    libraryId: library.id,
    userId: null,
    projectId: library.project_id,
    role: access.role,
    canEdit,
  };
}
