import { Module } from '@nestjs/common';
import { PDFModule } from '../pdf/pdf.module';
import { StorageModule } from '../storage/storage.module';
import { ArxivService } from './arxiv.service';
import { ArxivController } from './arxiv.controller';

@Module({
  imports: [PDFModule, StorageModule],
  controllers: [ArxivController],
  providers: [ArxivService],
  exports: [ArxivService],
})
export class ArxivModule {}
