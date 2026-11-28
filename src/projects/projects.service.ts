import { Injectable, NotFoundException } from '@nestjs/common';
import { CreateProjectDto } from './dto/create-project.dto';
import { UpdateProjectDto } from './dto/update-project.dto';
import { PrismaService } from '../prisma/prisma.service';
import { WorkspaceQuotaService } from '../modules/collaboration/workspace-quota.service';
import { PROJECT_NOT_FOUND } from '../common/access/project-access';
import { LIVE_CHAT, LIVE_MESSAGE, LIVE_PROJECT } from '../common/access/trash';

@Injectable()
export class ProjectsService {
  constructor(
    private prisma: PrismaService,
    private readonly quotaService: WorkspaceQuotaService,
  ) {}

  async create(userId: string, dto: CreateProjectDto) {
    // trash: a new project is in use.
    return this.prisma.project.create({
      data: {
        title: dto.title,
        description: dto.description,
        instructions: dto.instructions,
        created_by: userId,
        github_repo_url: dto.github_repo_url,
        gdrive_folder_id: dto.gdrive_folder_id,
      },
    });
  }

  /** The projects the person owns or is an active member of that are in use, each with `starred` (their own star). */
  async findAllByUser(userId: string) {
    const rows = await this.prisma.project.findMany({
      where: {
        ...LIVE_PROJECT,
        OR: [
          { created_by: userId },
          { members: { some: { user_id: userId, status: 'active' } } },
        ],
      },
      include: { stars: { where: { user_id: userId }, select: { id: true } } },
      orderBy: { last_activity_at: 'desc' },
    });
    return rows.map(({ stars, ...project }) => ({
      ...project,
      starred: stars.length > 0,
    }));
  }

  /** Callers check access first (assertProjectAccess answers 404 for a trashed project). Lists only the project's chats in use; `starred` is the reader's own star. */
  async findOne(id: string, userId?: string) {
    // trash: read after assertProjectAccess, which refuses a trashed project.
    const project = await this.prisma.project.findUnique({
      where: { id },
      include: {
        members: {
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
        },
        chats: {
          where: LIVE_CHAT,
          select: {
            id: true,
            title: true,
            created_at: true,
            // How many messages it holds: a learning path's step counts as started once its chat has any.
            _count: { select: { messages: { where: LIVE_MESSAGE } } },
          },
        },
      },
    });

    if (!project) {
      throw new NotFoundException(PROJECT_NOT_FOUND);
    }

    const quota = await this.quotaService.getProjectQuotaSnapshot(id);
    const starred = userId
      ? (await this.prisma.star.count({
          where: { user_id: userId, project_id: id },
        })) > 0
      : false;
    return { ...project, quota, starred };
  }

  async update(id: string, dto: UpdateProjectDto) {
    // trash: written after the route's assertProjectAccess, which refuses a trashed project.
    return this.prisma.project.update({
      where: { id },
      data: {
        ...(dto.title !== undefined ? { title: dto.title } : {}),
        ...(dto.description !== undefined
          ? { description: dto.description }
          : {}),
        ...(dto.instructions !== undefined
          ? { instructions: dto.instructions }
          : {}),
        ...(dto.github_repo_url !== undefined
          ? { github_repo_url: dto.github_repo_url }
          : {}),
        ...(dto.gdrive_folder_id !== undefined
          ? { gdrive_folder_id: dto.gdrive_folder_id }
          : {}),
        ...(dto.is_archived !== undefined
          ? { is_archived: dto.is_archived }
          : {}),
        updated_at: new Date(),
      },
    });
  }

  async getQuotaSnapshot(projectId: string) {
    return this.quotaService.getProjectQuotaSnapshot(projectId);
  }
}
