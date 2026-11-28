import { Module } from '@nestjs/common';
import { ProjectMembersService } from './project-members.service';
import { ProjectMembersController } from './project-members.controller';
import { PrismaService } from '../prisma/prisma.service';
import { CollaborationModule } from '../modules/collaboration/collaboration.module';
import { YjsModule } from '../yjs/yjs.module';

@Module({
  imports: [CollaborationModule, YjsModule],
  controllers: [ProjectMembersController],
  providers: [ProjectMembersService, PrismaService],
})
export class ProjectMembersModule {}
