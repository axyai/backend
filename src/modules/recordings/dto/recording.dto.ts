import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { HARD_LIMITS } from '../../../common/plan-limits';
import { MAX_TITLE } from '../recording-limits';

/** Starts a recording: what the file is, before it is uploaded. The server decides the key, the kind, and whether the plan allows it. */
export class StartRecordingDto {
  @IsUUID('all', { message: 'Say which chat the recording belongs to.' })
  chat_id: string;

  @IsString({ message: 'Give the file a name.' })
  @IsNotEmpty({ message: 'Give the file a name.' })
  @MaxLength(255, { message: 'Keep the file name under 255 characters.' })
  file_name: string;

  @IsString({ message: 'Say what kind of file it is.' })
  @Matches(/^[a-z]+\/[a-z0-9.+-]+(\s*;.*)?$/i, {
    message: 'The file type must be a media type such as audio/webm.',
  })
  @MaxLength(127, { message: 'That file type is too long.' })
  mime_type: string;

  @Type(() => Number)
  @IsInt({ message: 'The file size must be a whole number of bytes.' })
  @Min(1, { message: 'The file is empty.' })
  @Max(HARD_LIMITS.upload_bytes, { message: 'Files can be at most 200 MB.' })
  file_size: number;

  @Type(() => Number)
  @IsInt({ message: 'duration_ms must be a whole number of milliseconds.' })
  @Min(0, { message: 'duration_ms must be a whole number of milliseconds.' })
  duration_ms: number;

  @IsIn(['recorded', 'upload'], {
    message: 'The source must be "recorded" or "upload".',
  })
  source: 'recorded' | 'upload';

  @IsOptional()
  @IsString({ message: 'The title must be text.' })
  @MaxLength(MAX_TITLE, {
    message: `Keep the title under ${MAX_TITLE} characters.`,
  })
  title?: string;

  /** Loudness over time from the recorder, 0 to 1, for the player's waveform. */
  @IsOptional()
  @IsArray({ message: 'peaks must be a list of numbers from 0 to 1.' })
  @ArrayMaxSize(20_000, { message: 'Send at most 20,000 peaks.' })
  @IsNumber({}, { each: true, message: 'peaks must be numbers from 0 to 1.' })
  peaks?: number[];
}

export class RenameRecordingDto {
  @IsString({ message: 'Give the recording a title.' })
  @IsNotEmpty({ message: 'Give the recording a title.' })
  @MaxLength(MAX_TITLE, {
    message: `Keep the title under ${MAX_TITLE} characters.`,
  })
  title: string;
}
