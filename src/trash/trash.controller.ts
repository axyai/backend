import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  PipeTransform,
  Post,
  Put,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { TRASH_KINDS, TrashService, type TrashKind } from './trash.service';
import { STAR_KINDS, StarsService, type StarKind } from './stars.service';
import { TrashItemsDto } from './dto/trash-items.dto';

/** A path segment that must be one of `allowed`, refused with a sentence otherwise. */
class OneOf<T extends string> implements PipeTransform<string, T> {
  constructor(
    private readonly allowed: readonly T[],
    private readonly message: string,
  ) {}
  transform(value: string): T {
    if (!(this.allowed as readonly string[]).includes(value))
      throw new BadRequestException(this.message);
    return value as T;
  }
}
const KIND = new OneOf<TrashKind>(
  TRASH_KINDS,
  'The kind must be chat, project, panel, paper, or recording.',
);
const STAR_KIND = new OneOf<StarKind>(
  STAR_KINDS,
  'Only chats and projects can be starred.',
);

/** The trash (trash.service.ts says who sees, restores, and deletes what): list, restore and delete forever one item or a selection, and empty it. Moving into the trash is each thing's own DELETE route. */
@Controller('trash')
export class TrashController {
  constructor(private readonly trash: TrashService) {}

  @Get()
  list(@CurrentUser('id') userId: string) {
    return this.trash.list(userId);
  }

  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  @Post('restore')
  @HttpCode(HttpStatus.OK)
  async restoreMany(
    @CurrentUser('id') userId: string,
    @Body() dto: TrashItemsDto,
  ) {
    return { results: await this.trash.restoreMany(userId, dto.items) };
  }

  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  @Post('delete')
  @HttpCode(HttpStatus.OK)
  async deleteMany(
    @CurrentUser('id') userId: string,
    @Body() dto: TrashItemsDto,
  ) {
    return { results: await this.trash.deleteForeverMany(userId, dto.items) };
  }

  @Post(':kind/:id/restore')
  @HttpCode(HttpStatus.OK)
  restore(
    @CurrentUser('id') userId: string,
    @Param('kind', KIND) kind: TrashKind,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.trash.restore(userId, kind, id);
  }

  @Delete(':kind/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async deleteForever(
    @CurrentUser('id') userId: string,
    @Param('kind', KIND) kind: TrashKind,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    await this.trash.deleteForever(userId, kind, id);
  }

  @Throttle({ default: { ttl: 60_000, limit: 5 } })
  @Delete()
  empty(@CurrentUser('id') userId: string) {
    return this.trash.empty(userId);
  }
}

/** A person's own stars on chats and projects. */
@Controller('stars')
export class StarsController {
  constructor(private readonly stars: StarsService) {}

  @Get()
  list(@CurrentUser('id') userId: string) {
    return this.stars.list(userId);
  }

  @Put(':kind/:id')
  star(
    @CurrentUser('id') userId: string,
    @Param('kind', STAR_KIND) kind: StarKind,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.stars.star(userId, kind, id);
  }

  @Delete(':kind/:id')
  unstar(
    @CurrentUser('id') userId: string,
    @Param('kind', STAR_KIND) kind: StarKind,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.stars.unstar(userId, kind, id);
  }
}
