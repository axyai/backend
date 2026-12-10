/**
 * A person's own stars on chats and projects: private to them, whatever their role, and kept across devices. Starring needs the right to read the thing (404 otherwise, as everywhere); unstarring never does, so a star on something taken away can still be cleared. A starred thing in the trash is left out of every answer and keeps its star, so restoring it brings the star back; deleting it for good deletes the star with it (a cascade).
 */
import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import {
  CHAT_NOT_FOUND,
  chatAccessAllows,
  getChatAccess,
} from '../common/access/chat-access';
import {
  PROJECT_NOT_FOUND,
  getProjectAccess,
  projectRoleAllows,
} from '../common/access/project-access';
import { LIVE_CHAT, LIVE_PROJECT } from '../common/access/trash';

export type StarKind = 'chat' | 'project';
export const STAR_KINDS = ['chat', 'project'] as const;

@Injectable()
export class StarsService {
  constructor(private readonly prisma: PrismaService) {}

  /** The person's starred chats and projects that are in use and that they may still read, newest star first. */
  async list(userId: string) {
    const rows = await this.prisma.star.findMany({
      where: {
        user_id: userId,
        OR: [{ chat: LIVE_CHAT }, { project: LIVE_PROJECT }],
      },
      orderBy: { created_at: 'desc' },
      select: {
        created_at: true,
        chat: { select: { id: true, title: true, project_id: true } },
        project: { select: { id: true, title: true } },
      },
    });
    const chats: {
      id: string;
      title: string;
      project_id: string | null;
      starred_at: Date;
    }[] = [];
    const projects: { id: string; title: string; starred_at: Date }[] = [];
    for (const row of rows) {
      if (row.chat) {
        if (
          chatAccessAllows(
            await getChatAccess(this.prisma, userId, row.chat.id),
            'read',
          )
        )
          chats.push({ ...row.chat, starred_at: row.created_at });
      } else if (row.project) {
        const access = await getProjectAccess(
          this.prisma,
          userId,
          row.project.id,
        );
        if (projectRoleAllows(access?.role ?? null, 'read'))
          projects.push({ ...row.project, starred_at: row.created_at });
      }
    }
    return { chats, projects };
  }

  async star(userId: string, kind: StarKind, id: string) {
    if (kind === 'chat') {
      if (
        !chatAccessAllows(await getChatAccess(this.prisma, userId, id), 'read')
      )
        throw new NotFoundException(CHAT_NOT_FOUND);
      await this.prisma.star.createMany({
        data: [{ user_id: userId, chat_id: id }],
        skipDuplicates: true,
      });
    } else {
      const access = await getProjectAccess(this.prisma, userId, id);
      if (!projectRoleAllows(access?.role ?? null, 'read'))
        throw new NotFoundException(PROJECT_NOT_FOUND);
      await this.prisma.star.createMany({
        data: [{ user_id: userId, project_id: id }],
        skipDuplicates: true,
      });
    }
    return { kind, id, starred: true };
  }

  async unstar(userId: string, kind: StarKind, id: string) {
    await this.prisma.star.deleteMany({
      where: {
        user_id: userId,
        ...(kind === 'chat' ? { chat_id: id } : { project_id: id }),
      },
    });
    return { kind, id, starred: false };
  }
}
