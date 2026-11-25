import { Controller, Get, Query } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { LookupPaperDto, SearchPapersDto } from './dto/search-papers.dto';
import type { LookupResponse, SearchResponse } from './paper.types';
import { PapersService } from './papers.service';

/** Paper search across the open scholarly indexes, for anyone signed in. Each search fans out to five outside services, so both routes are held to 20 requests a minute per address. */
@Controller('papers')
export class PapersController {
  constructor(private readonly papersService: PapersService) {}

  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  @Get('search')
  search(@Query() dto: SearchPapersDto): Promise<SearchResponse> {
    return this.papersService.search(dto);
  }

  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  @Get('lookup')
  lookup(@Query() dto: LookupPaperDto): Promise<LookupResponse> {
    return this.papersService.lookup(dto.id);
  }
}
