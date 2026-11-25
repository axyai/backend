import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import {
  BulkDto,
  CreateFolderDto,
  CreateTagDto,
  ExportDto,
  ImportDto,
  LibraryScopeDto,
  ListItemsDto,
  MergeTagDto,
  SavedCheckBodyDto,
  SavedCheckDto,
  SaveItemDto,
  SaveOwnDto,
  UpdateFolderDto,
  UpdateItemDto,
  UpdatePaperDto,
  UpdateTagDto,
} from './dto/library.dto';
import { LibraryTransferService } from './library-transfer.service';
import { LibraryService } from './library.service';

/** A malformed id is a row that does not exist, answered as such. */
const id = (message: string) =>
  new ParseUUIDPipe({ exceptionFactory: () => new NotFoundException(message) });

const ITEM = id(
  'That paper is not in your library, or you do not have access to it.',
);
const FOLDER = id(
  'That folder does not exist, or you do not have access to it.',
);
const TAG = id('That tag does not exist, or you do not have access to it.');
const PDF = id('That PDF does not exist, or you do not have access to it.');

/**
 * Saved papers. Every route is signed in. `project` (a query parameter, or a body field on writes) names a project's library; without it the route works on the person's own. Saving from search may ask the indexes (when the server has not seen the paper in the last two hours), so it is held to 30 a minute; an import to 10 a minute.
 */
@Controller('library')
export class LibraryController {
  constructor(
    private readonly library: LibraryService,
    private readonly transfer: LibraryTransferService,
  ) {}

  @Get('libraries')
  libraries(@CurrentUser('id') userId: string) {
    return this.library.libraries(userId);
  }

  @Get()
  overview(@CurrentUser('id') userId: string, @Query() scope: LibraryScopeDto) {
    return this.library.overview(userId, scope.project);
  }

  @Get('items')
  list(@CurrentUser('id') userId: string, @Query() dto: ListItemsDto) {
    return this.library.list(userId, dto);
  }

  @Get('saved')
  saved(@CurrentUser('id') userId: string, @Query() dto: SavedCheckDto) {
    return this.library.saved(userId, dto.ids, dto.project);
  }

  /** The same check with the ids in the body, for ids that hold a comma. */
  @Post('saved')
  @HttpCode(HttpStatus.OK)
  savedFromBody(
    @CurrentUser('id') userId: string,
    @Body() dto: SavedCheckBodyDto,
  ) {
    return this.library.saved(userId, dto.ids, dto.project);
  }

  @Get('pdf/:pdfId')
  forPdf(
    @CurrentUser('id') userId: string,
    @Param('pdfId', PDF) pdfId: string,
  ) {
    return this.library.forPdf(userId, pdfId);
  }

  @Get('items/:id')
  get(@CurrentUser('id') userId: string, @Param('id', ITEM) itemId: string) {
    return this.library.get(userId, itemId);
  }

  @Throttle({ default: { ttl: 60_000, limit: 30 } })
  @Post('items')
  save(@CurrentUser('id') userId: string, @Body() dto: SaveItemDto) {
    return this.library.save(userId, dto.paper_id, dto.project);
  }

  @Post('items/own')
  saveOwn(@CurrentUser('id') userId: string, @Body() dto: SaveOwnDto) {
    return this.library.saveOwn(userId, dto);
  }

  @Post('items/bulk')
  @HttpCode(HttpStatus.OK)
  bulk(@CurrentUser('id') userId: string, @Body() dto: BulkDto) {
    return this.library.bulk(userId, dto);
  }

  @Patch('items/:id')
  update(
    @CurrentUser('id') userId: string,
    @Param('id', ITEM) itemId: string,
    @Body() dto: UpdateItemDto,
  ) {
    return this.library.update(userId, itemId, dto);
  }

  @Patch('items/:id/paper')
  updatePaper(
    @CurrentUser('id') userId: string,
    @Param('id', ITEM) itemId: string,
    @Body() dto: UpdatePaperDto,
  ) {
    return this.library.updatePaper(userId, itemId, dto);
  }

  @Delete('items/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(
    @CurrentUser('id') userId: string,
    @Param('id', ITEM) itemId: string,
  ) {
    await this.library.remove(userId, itemId);
  }

  @Post('folders')
  createFolder(
    @CurrentUser('id') userId: string,
    @Body() dto: CreateFolderDto,
  ) {
    return this.library.createFolder(userId, dto);
  }

  @Patch('folders/:id')
  updateFolder(
    @CurrentUser('id') userId: string,
    @Param('id', FOLDER) folderId: string,
    @Body() dto: UpdateFolderDto,
  ) {
    return this.library.updateFolder(userId, folderId, dto);
  }

  @Delete('folders/:id')
  deleteFolder(
    @CurrentUser('id') userId: string,
    @Param('id', FOLDER) folderId: string,
  ) {
    return this.library.deleteFolder(userId, folderId);
  }

  @Post('tags')
  createTag(@CurrentUser('id') userId: string, @Body() dto: CreateTagDto) {
    return this.library.createTag(userId, dto);
  }

  @Patch('tags/:id')
  updateTag(
    @CurrentUser('id') userId: string,
    @Param('id', TAG) tagId: string,
    @Body() dto: UpdateTagDto,
  ) {
    return this.library.updateTag(userId, tagId, dto);
  }

  @Delete('tags/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async deleteTag(
    @CurrentUser('id') userId: string,
    @Param('id', TAG) tagId: string,
  ) {
    await this.library.deleteTag(userId, tagId);
  }

  @Post('tags/:id/merge')
  @HttpCode(HttpStatus.OK)
  mergeTag(
    @CurrentUser('id') userId: string,
    @Param('id', TAG) tagId: string,
    @Body() dto: MergeTagDto,
  ) {
    return this.library.mergeTag(userId, tagId, dto.into);
  }

  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @Post('import')
  @HttpCode(HttpStatus.OK)
  import(@CurrentUser('id') userId: string, @Body() dto: ImportDto) {
    return this.transfer.import(userId, dto);
  }

  @Post('export')
  @HttpCode(HttpStatus.OK)
  export(@CurrentUser('id') userId: string, @Body() dto: ExportDto) {
    return this.transfer.export(userId, dto);
  }
}
