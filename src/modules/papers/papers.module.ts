import { Module } from '@nestjs/common';
import { PapersController } from './papers.controller';
import { PapersService } from './papers.service';

/** Paper search and lookup. Nothing here touches the database; a saved library would store the `Paper` shape these routes return, keyed by its `id`. */
@Module({
  controllers: [PapersController],
  providers: [PapersService],
  exports: [PapersService],
})
export class PapersModule {}
