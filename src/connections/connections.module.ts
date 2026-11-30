import { Module } from '@nestjs/common';
import { StorageModule } from '../modules/storage/storage.module';
import { PDFModule } from '../modules/pdf/pdf.module';
import { LibraryModule } from '../modules/library/library.module';
import {
  ConnectionsController,
  LinkedSourcesController,
  ZoteroController,
} from './connections.controller';
import { ConnectionsService } from './connections.service';
import { LinkedSourcesService } from './linked-sources.service';
import { ZoteroSyncService } from './zotero/zotero-sync.service';

/** GitHub, Google Drive, Dropbox, OneDrive, and Zotero: a person's connected accounts, what chats and projects read from them (connections.service.ts, linked-sources.service.ts), and the Zotero library synced into their papers (zotero/zotero-sync.service.ts). */
@Module({
  imports: [StorageModule, PDFModule, LibraryModule],
  controllers: [
    ConnectionsController,
    LinkedSourcesController,
    ZoteroController,
  ],
  providers: [ConnectionsService, LinkedSourcesService, ZoteroSyncService],
  exports: [ConnectionsService, LinkedSourcesService],
})
export class ConnectionsModule {}
