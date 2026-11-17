import { Module } from '@nestjs/common';
import { PanelsService } from './panels.service';
import { PrismaModule } from '../prisma/prisma.module';
import { StorageModule } from '../modules/storage/storage.module';

@Module({
  imports: [PrismaModule, StorageModule],
  controllers: [],
  providers: [PanelsService],
  exports: [PanelsService],
})
export class PanelsModule {}
