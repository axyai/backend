import { Module } from '@nestjs/common';
import { ChatParticipantsService } from './chat-participants.service';
import { ChatParticipantsController } from './chat-participants.controller';
import { PrismaService } from '../prisma/prisma.service';

@Module({
  imports: [],
  controllers: [ChatParticipantsController],
  providers: [ChatParticipantsService, PrismaService],
})
export class ChatParticipantsModule {}
