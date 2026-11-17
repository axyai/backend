import { Type } from 'class-transformer';
import {
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { HARD_LIMITS } from '../../../common/plan-limits';

/** The largest file the server stores for anyone, whatever the plan (common/plan-limits.ts HARD_LIMITS); each plan's own limit is checked by PlanLimitsService. */
export const MAX_UPLOAD_BYTES = HARD_LIMITS.upload_bytes;

/** Asks for an address to upload one file to. A chat or project, when given, must be one the person may change. */
export class GeneratePresignedUrlDto {
  @IsString({ message: 'Give the file a name.' })
  @IsNotEmpty({ message: 'Give the file a name.' })
  @MaxLength(255, { message: 'Keep the file name under 255 characters.' })
  fileName: string;

  @IsString({ message: 'Say what kind of file it is.' })
  @Matches(/^[a-z]+\/[a-z0-9.+-]+$/i, {
    message: 'The file type must be a media type such as application/pdf.',
  })
  @MaxLength(127, { message: 'That file type is too long.' })
  fileType: string;

  @Type(() => Number)
  @IsInt({ message: 'The file size must be a whole number of bytes.' })
  @Min(1, { message: 'The file is empty.' })
  @Max(MAX_UPLOAD_BYTES, { message: 'Files can be at most 200 MB.' })
  fileSize: number;

  /** How many files the upload this one belongs to holds, so a plan's files-per-upload limit refuses the whole upload before its first file. */
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'batchSize must be a whole number of files.' })
  @Min(1, { message: 'batchSize must be at least 1.' })
  @Max(1000, { message: 'batchSize must be at most 1,000.' })
  batchSize?: number;

  @IsOptional()
  @IsUUID('all', { message: 'chatId must be a chat id.' })
  chatId?: string;

  @IsOptional()
  @IsUUID('all', { message: 'projectId must be a project id.' })
  projectId?: string;
}

/** What the upload route answers with; a response shape, so it has no validation. */
export class PresignedUrlResponseDto {
  uploadUrl: string;
  s3Key: string;
  s3Url: string;
  quota?: Array<{
    limit: number;
    used: number;
    remaining: number;
    scope: 'chat' | 'project';
    id: string;
  }>;
}
