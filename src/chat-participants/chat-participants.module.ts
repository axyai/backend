import { Module } from '@nestjs/common';
import { ChatParticipantsService } from './chat-participants.service';
import { ChatParticipantsController } from './chat-participants.controller';
import { PrismaService } from '../prisma/prisma.service';
import { CollaborationModule } from '../modules/collaboration/collaboration.module';
import { YjsModule } from '../yjs/yjs.module';

@Module({
  imports: [CollaborationModule, YjsModule],
  controllers: [ChatParticipantsController],
  providers: [ChatParticipantsService, PrismaService],
})
export class ChatParticipantsModule {}
