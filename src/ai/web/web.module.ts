/**
 * Web search and page reading for the assistant (web-search.service.ts, page-reader.ts), and grounded answers in the ordinary chat (grounding.service.ts, which installs itself on the chat service).
 */
import { Module } from '@nestjs/common';
import { PapersModule } from '../../modules/papers/papers.module';
import { WebSearchService } from './web-search.service';
import { PageReader } from './page-reader';
import { GroundingService } from './grounding.service';

@Module({
  imports: [ PapersModule],
  providers: [WebSearchService, PageReader, GroundingService],
  exports: [WebSearchService, PageReader, GroundingService],
})
export class WebModule {}
