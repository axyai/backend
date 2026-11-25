import { Module } from '@nestjs/common';
import { PapersModule } from '../papers/papers.module';
import { LibraryController } from './library.controller';
import { LibraryMatchService } from './library-match.service';
import { LibraryTransferService } from './library-transfer.service';
import { LibraryService } from './library.service';

/** Saved papers: a person's library and each project's, with folders, tags, notes, reading state, import, and export. Papers are saved from search through PapersService, whose recent answers and lookups are the only source of catalogue rows. */
@Module({
  imports: [PapersModule],
  controllers: [LibraryController],
  providers: [LibraryService, LibraryTransferService, LibraryMatchService],
  exports: [LibraryService, LibraryMatchService],
})
export class LibraryModule {}
