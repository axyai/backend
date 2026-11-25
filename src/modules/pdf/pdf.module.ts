import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { PrismaModule } from '../../prisma/prisma.module';
import { StorageModule } from '../storage/storage.module';
import { PDFService } from './pdf.service';
import { PDFController } from './pdf.controller';
import { PDFRAGService } from './pdf-rag.service';
import { PdfReadingService } from './pdf-reading.service';
import { OpticalReadingService } from './optical-reading.service';
import { OpticalClient } from './optical-client.service';

@Module({
  imports: [PrismaModule, StorageModule, ConfigModule],
  controllers: [PDFController],
  providers: [
    PDFService,
    PDFRAGService,
    OpticalClient,
    OpticalReadingService,
    PdfReadingService,
  ],
  exports: [
    PDFService,
    PDFRAGService,
    PdfReadingService,
    OpticalReadingService,
  ],
})
export class PDFModule {}
