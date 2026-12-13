/**
 * Deep research (research.service.ts) and its routes, on the chat service, web search and page reading (web/), paper search, and the library.
 */
import { Module } from '@nestjs/common';
import { AIModule } from '../ai.module';
import { WebModule } from '../web/web.module';
import { PapersModule } from '../../modules/papers/papers.module';
import { LibraryModule } from '../../modules/library/library.module';
import { ResearchController } from './research.controller';
import { ResearchService } from './research.service';

@Module({
  imports: [AIModule, WebModule, PapersModule, LibraryModule],
  controllers: [ResearchController],
  providers: [ResearchService],
})
export class ResearchModule {}
