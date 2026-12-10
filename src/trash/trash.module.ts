import { Global, Module } from '@nestjs/common';
import { StorageModule } from '../modules/storage/storage.module';
import { TrashService } from './trash.service';
import { TrashPurgeService } from './trash-purge.service';
import { StorageCleanupService } from './storage-cleanup.service';
import { StarsService } from './stars.service';
import { StarsController, TrashController } from './trash.controller';

/** The trash, stars, and real deletion's bucket cleanup. Global, so the routes that move things into the trash (chats, projects, panels, papers) and account deletion reach it without importing this module. */
@Global()
@Module({
  imports: [StorageModule],
  controllers: [TrashController, StarsController],
  providers: [
    TrashService,
    TrashPurgeService,
    StorageCleanupService,
    StarsService,
  ],
  exports: [TrashService, StorageCleanupService, StarsService],
})
export class TrashModule {}
