import { Module } from '@nestjs/common';
import { DoiController } from './doi.controller';
import { DoiService } from './doi.service';
import { PDFModule } from '../pdf/pdf.module';
import { StorageModule } from '../storage/storage.module';

@Module({
  imports: [PDFModule, StorageModule],
  controllers: [DoiController],
  providers: [DoiService],
  exports: [DoiService],
})
export class DoiModule {}
