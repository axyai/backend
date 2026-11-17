import { Type } from 'class-transformer';
import {
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export class VersionHistoryQuery {
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'limit must be a whole number.' })
  @Min(1, { message: 'limit must be at least 1.' })
  @Max(100, { message: 'limit can be at most 100.' })
  limit?: number;
}

export class VersionDiffQuery {
  @IsOptional()
  @Matches(
    /^(current|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i,
    { message: 'compareWith must be a version id, or current.' },
  )
  compareWith?: string;
}

/** The storage key of a picture on a whiteboard, as its upload returned it. */
export class PanelImageQuery {
  @IsString({ message: 'Say which picture to show.' })
  @IsNotEmpty({ message: 'Say which picture to show.' })
  @MaxLength(512, { message: 'That picture key is too long.' })
  key: string;
}
