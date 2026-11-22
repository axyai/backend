/**
 * Web search and page reading for the assistant (web-search.service.ts, page-reader.ts), and grounded answers in the ordinary chat (grounding.service.ts, which installs itself on the chat service).
 */
import { Module } from '@nestjs/common';
import { WebSearchService } from './web-search.service';
import { GroundingService } from './grounding.service';

@Module({
  imports: [],
  providers: [WebSearchService, GroundingService],
  exports: [WebSearchService, GroundingService],
})
export class WebModule {}
