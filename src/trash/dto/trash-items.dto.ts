import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsUUID,
  ValidateNested,
} from 'class-validator';
import { TRASH_KINDS, type TrashKind } from '../trash.service';

export class TrashItemRef {
  @IsIn(TRASH_KINDS, {
    message: 'kind must be chat, project, panel, paper, or recording.',
  })
  kind!: TrashKind;

  @IsUUID('all', { message: 'id must be the id of an item in the trash.' })
  id!: string;
}

/** Several items at once, for Restore and Delete forever on a selection. */
export class TrashItemsDto {
  @IsArray({ message: 'items must be a list of { kind, id }.' })
  @ArrayMinSize(1, { message: 'Choose at least one item.' })
  @ArrayMaxSize(200, { message: 'Choose at most 200 items at a time.' })
  @ValidateNested({ each: true })
  @Type(() => TrashItemRef)
  items!: TrashItemRef[];
}
