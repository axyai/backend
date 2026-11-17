import { Module } from '@nestjs/common';
import { ChatsController } from './chats.controller';
import { PrismaService } from '../prisma/prisma.service';
import { MessagesModule } from '../messages/messages.module';

@Module({
  imports: [MessagesModule],
  controllers: [ChatsController],
  providers: [ PrismaService],
  exports: [],
})
export class ChatsModule {}
