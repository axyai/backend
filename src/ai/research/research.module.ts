/**
 * Deep research (research.service.ts) and its routes, on the chat service, web search and page reading (web/), paper search, and the library.
 */
import { Module } from '@nestjs/common';
import { WebModule } from '../web/web.module';
import { ResearchController } from './research.controller';

@Module({
  imports: [ WebModule,],
  controllers: [ResearchController],
  providers: [],
})
export class ResearchModule {}
