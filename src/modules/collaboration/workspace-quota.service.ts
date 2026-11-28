import { Injectable, ForbiddenException, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { LIVE_CHAT, LIVE_PDF } from '../../common/access/trash';

export interface WorkspaceQuotaResult {
  limit: number;
  used: number;
  remaining: number;
  scope: 'chat' | 'project';
  id: string;
}

/** The most one account may keep stored, whatever its plan: 20 GB of papers, recordings, and attachments it uploaded, counted from the sizes the bucket reported. A hard ceiling against abuse, not a plan limit; change it here. */
export const ACCOUNT_STORAGE_BYTES = 20 * 1024 * 1024 * 1024;

@Injectable()
export class WorkspaceQuotaService {
  private readonly logger = new Logger(WorkspaceQuotaService.name);

  constructor(private readonly prisma: PrismaService) {}

  private getChatLimitBytes(): number {
    const envValue = process.env.CHAT_UPLOAD_LIMIT_MB;
    const fallbackMb = envValue ? parseInt(envValue, 10) : 500;
    return fallbackMb * 1024 * 1024;
  }

  private getProjectLimitBytes(): number {
    const envValue = process.env.PROJECT_UPLOAD_LIMIT_MB;
    const fallbackMb = envValue ? parseInt(envValue, 10) : 2048;
    return fallbackMb * 1024 * 1024;
  }

  getChatLimit(): number {
    return this.getChatLimitBytes();
  }

  getProjectLimit(): number {
    return this.getProjectLimitBytes();
  }

  async ensureChatQuota(
    chatId: string,
    incomingBytes: number,
  ): Promise<WorkspaceQuotaResult> {
    const limit = this.getChatLimitBytes();
    const used = await this.calculateChatUsage(chatId);

    if (used + incomingBytes > limit) {
      const remaining = Math.max(limit - used, 0);
      this.logger.warn(
        `Chat ${chatId} exceeded quota. Used=${used}, incoming=${incomingBytes}, limit=${limit}`,
      );
      throw new ForbiddenException({
        reason: 'chat_quota_exceeded',
        limit,
        used,
        remaining,
      });
    }

    return {
      limit,
      used: used + incomingBytes,
      remaining: Math.max(limit - (used + incomingBytes), 0),
      scope: 'chat',
      id: chatId,
    };
  }

  async ensureProjectQuota(
    projectId: string,
    incomingBytes: number,
  ): Promise<WorkspaceQuotaResult> {
    const limit = this.getProjectLimitBytes();
    const used = await this.calculateProjectUsage(projectId);

    if (used + incomingBytes > limit) {
      const remaining = Math.max(limit - used, 0);
      this.logger.warn(
        `Project ${projectId} exceeded quota. Used=${used}, incoming=${incomingBytes}, limit=${limit}`,
      );
      throw new ForbiddenException({
        reason: 'project_quota_exceeded',
        limit,
        used,
        remaining,
      });
    }

    return {
      limit,
      used: used + incomingBytes,
      remaining: Math.max(limit - (used + incomingBytes), 0),
      scope: 'project',
      id: projectId,
    };
  }

  /** Throws 403 `reason: "account_quota_exceeded"` when `incomingBytes` more would take what the person has stored past ACCOUNT_STORAGE_BYTES. Papers and recordings in the trash still count: their files stay in the bucket until the purge. */
  async ensureAccountQuota(
    userId: string,
    incomingBytes: number,
  ): Promise<void> {
    const limit = ACCOUNT_STORAGE_BYTES;
    const used = await this.calculateAccountUsage(userId);
    if (used + incomingBytes > limit) {
      this.logger.warn(
        `Account ${userId} exceeded storage. Used=${used}, incoming=${incomingBytes}, limit=${limit}`,
      );
      throw new ForbiddenException({
        reason: 'account_quota_exceeded',
        limit,
        used,
        remaining: Math.max(limit - used, 0),
        message:
          'Your account has reached the most Axya stores for one person. Remove files you no longer need, and empty them from the trash, to add more.',
      });
    }
  }

  async calculateAccountUsage(userId: string): Promise<number> {
    const [pdfs, recordings, files] = await Promise.all([
      // trash: a paper in the trash is still in the bucket until the purge, so it counts.
      this.prisma.pDF.aggregate({
        where: { uploaded_by: userId },
        _sum: { file_size: true },
      }),
      // trash: a recording in the trash is still in the bucket until the purge, so it counts.
      this.prisma.recording.aggregate({
        where: { created_by: userId },
        _sum: { file_size: true },
      }),
      this.prisma.file.aggregate({
        where: { uploaded_by: userId },
        _sum: { size: true },
      }),
    ]);
    return (
      Number(pdfs?._sum?.file_size ?? 0) +
      Number(recordings?._sum?.file_size ?? 0) +
      Number(files?._sum?.size ?? 0)
    );
  }

  async calculateChatUsage(chatId: string): Promise<number> {
    const messageFiles = await this.prisma.messageFile.findMany({
      where: {
        message: {
          chat_id: chatId,
        },
      },
      include: {
        file: {
          select: {
            size: true,
          },
        },
      },
    });

    const attachments = messageFiles.reduce(
      (total, mf) => total + (mf.file?.size || 0),
      0,
    );

    // A chat's storage counts the papers in use there; a paper in the trash is not in the chat (common/access/trash.ts).
    const pdfAggregate = await this.prisma.pDF.aggregate({
      where: { chat_id: chatId, ...LIVE_PDF },
      _sum: { file_size: true },
    });

    const pdfSize = pdfAggregate._sum.file_size || 0;

    return attachments + pdfSize;
  }

  async calculateProjectUsage(projectId: string): Promise<number> {
    const projectFiles = await this.prisma.projectFile.findMany({
      where: { project_id: projectId },
      include: {
        file: {
          select: { size: true },
        },
      },
    });

    const projectFileSize = projectFiles.reduce(
      (total, pf) => total + (pf.file?.size || 0),
      0,
    );

    const chatAttachments = await this.prisma.messageFile.findMany({
      where: {
        message: {
          chat: {
            project_id: projectId,
            ...LIVE_CHAT,
          },
        },
      },
      include: {
        file: {
          select: { size: true },
        },
      },
    });

    const attachmentsSize = chatAttachments.reduce(
      (total, mf) => total + (mf.file?.size || 0),
      0,
    );

    const pdfAggregate = await this.prisma.pDF.aggregate({
      where: {
        ...LIVE_PDF,
        chat: {
          project_id: projectId,
          ...LIVE_CHAT,
        },
      },
      _sum: { file_size: true },
    });

    const pdfSize = pdfAggregate._sum.file_size || 0;

    return projectFileSize + attachmentsSize + pdfSize;
  }

  async getChatQuotaSnapshot(chatId: string): Promise<WorkspaceQuotaResult> {
    const limit = this.getChatLimitBytes();
    const used = await this.calculateChatUsage(chatId);
    return {
      limit,
      used,
      remaining: Math.max(limit - used, 0),
      scope: 'chat',
      id: chatId,
    };
  }

  async getProjectQuotaSnapshot(
    projectId: string,
  ): Promise<WorkspaceQuotaResult> {
    const limit = this.getProjectLimitBytes();
    const used = await this.calculateProjectUsage(projectId);
    return {
      limit,
      used,
      remaining: Math.max(limit - used, 0),
      scope: 'project',
      id: projectId,
    };
  }
}
