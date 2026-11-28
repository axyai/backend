import { Module } from '@nestjs/common';
import { ChatsService } from './chats.service';
import { ChatsController } from './chats.controller';
import { PrismaService } from '../prisma/prisma.service';
import { MessagesModule } from '../messages/messages.module';
import { CollaborationModule } from '../modules/collaboration/collaboration.module';

@Module({
  imports: [MessagesModule, CollaborationModule],
  controllers: [ChatsController],
  providers: [ChatsService, PrismaService],
  exports: [ChatsService],
})
export class ChatsModule {}
