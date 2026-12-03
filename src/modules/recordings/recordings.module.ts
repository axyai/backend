import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { StorageModule } from '../storage/storage.module';
import { MediaClient } from './media-client.service';
import { RecordingWorker } from './recording-worker.service';
import { RecordingsController } from './recordings.controller';
import { RecordingsService } from './recordings.service';

/** Audio recordings and video analysis: a chat's recordings, their transcripts, and the worker that transcribes them (recordings.service.ts, recording-worker.service.ts). */
@Module({
  imports: [StorageModule, ConfigModule],
  controllers: [RecordingsController],
  providers: [RecordingsService, RecordingWorker, MediaClient],
  exports: [RecordingsService, RecordingWorker],
})
export class RecordingsModule {}
