import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';

/** Starts a round trip. `return_to` is a path on the site to go back to; `chat_id` or `project_id` is where files picked on the way (Google Drive) are added. */
export class StartConnectionDto {
  @IsOptional()
  @IsString()
  @MaxLength(512)
  return_to?: string;

  @IsOptional()
  @IsUUID('all', { message: 'Say which chat to add the files to.' })
  chat_id?: string;

  @IsOptional()
  @IsUUID('all', { message: 'Say which project to add the files to.' })
  project_id?: string;
}

/** Finishes a round trip with what the provider sent the browser back with: the code and the state, or for Zotero (OAuth 1.0a) the verifier as `code` and the request token as `state`. */
export class FinishConnectionDto {
  @IsString({ message: 'The provider sent no code. Start connecting again.' })
  @MinLength(1, {
    message: 'The provider sent no code. Start connecting again.',
  })
  @MaxLength(4096)
  code: string;

  @IsString({
    message: 'That sign-in could not be finished. Start connecting again.',
  })
  @MaxLength(128)
  state: string;

  /** The ids of the files picked in the provider's own window. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100, { message: 'Pick at most 100 files at a time.' })
  @IsString({ each: true })
  @MaxLength(300, { each: true })
  picked_file_ids?: string[];
}

export class LinkFileDto {
  @IsString()
  @MaxLength(300)
  id: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  name?: string;
}

/** What a link points at: a repository at a branch with a path filter, a folder, or chosen files. */
export class LinkTargetDto {
  @IsIn(['repository', 'folder', 'files'], {
    message: 'A source is a repository, a folder, or files.',
  })
  kind: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  repository?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  branch?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000, { message: 'Keep the path filter under 2,000 characters.' })
  paths?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  folder?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  name?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200, { message: 'Choose at most 200 files at a time.' })
  @ValidateNested({ each: true })
  @Type(() => LinkFileDto)
  files?: LinkFileDto[];
}

/** Links a chat or a project (one of the two) to a place at a connected provider. */
export class AddSourceDto extends LinkTargetDto {
  @IsOptional()
  @IsUUID('all', { message: 'Say which chat to add it to.' })
  chat_id?: string;

  @IsOptional()
  @IsUUID('all', { message: 'Say which project to add it to.' })
  project_id?: string;

  @IsIn(['github', 'drive', 'dropbox', 'onedrive', 'test'], {
    message: 'That is not a provider Axya connects to.',
  })
  provider: string;
}

/** Where a paper's PDF fetched from Zotero goes. */
export class ZoteroPdfDto {
  @IsUUID('all', { message: 'Say which chat to add the PDF to.' })
  chat_id: string;
}
