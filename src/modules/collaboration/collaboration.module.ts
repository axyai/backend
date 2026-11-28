import { Module } from '@nestjs/common';
import { CollaborationInviteService } from './collaboration-invite.service';
import { CollaborationEmailService } from './collaboration-email.service';
import { WorkspaceQuotaService } from './workspace-quota.service';
import { PrismaService } from '../../prisma/prisma.service';

@Module({
  providers: [
    CollaborationInviteService,
    CollaborationEmailService,
    WorkspaceQuotaService,
    PrismaService,
  ],
  exports: [CollaborationInviteService, WorkspaceQuotaService],
})
export class CollaborationModule {}
