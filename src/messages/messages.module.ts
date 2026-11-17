import { Module } from '@nestjs/common';
import { MessagesController } from './messages.controller';
import { PrismaService } from '../prisma/prisma.service';
import { StorageModule } from '../modules/storage/storage.module';

@Module({
  imports: [StorageModule],
  controllers: [MessagesController],
  providers: [ PrismaService],
  exports: [],
})
export class MessagesModule {}
