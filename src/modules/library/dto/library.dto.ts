import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import { EXPORT_FORMATS, type ExportFormat } from '../export';
import { KEY_PATTERN } from '../citation';
import {
  ITEM_SORTS,
  LIBRARY_LIMITS,
  READ_STATUSES,
  TAG_COLORS,
  type ItemSort,
  type ReadStatus,
  type TagColor,
} from '../library.types';

const trimmed = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;
const blankToUndefined = ({ value }: { value: unknown }) =>
  typeof value === 'string' && !value.trim()
    ? undefined
    : typeof value === 'string'
      ? value.trim()
      : value;

/** "true", "1", and "yes" mean yes; "false", "0", and "no" mean no. */
const flag = ({ value }: { value: unknown }) => {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'string') return value;
  const text = value.trim().toLowerCase();
  if (['true', '1', 'yes'].includes(text)) return true;
  if (['false', '0', 'no'].includes(text)) return false;
  return value;
};

/** `a,b` or the parameter repeated, as a list without repeats. */
const list = ({ value }: { value: unknown }) => {
  if (value === undefined || value === null || value === '') return undefined;
  const parts = (Array.isArray(value) ? value : [value])
    .flatMap((entry: unknown) =>
      typeof entry === 'string' ? entry.split(',') : [],
    )
    .map((entry) => entry.trim())
    .filter(Boolean);
  return [...new Set(parts)];
};

const FIRST_YEAR = 1000;
const LAST_YEAR = () => new Date().getUTCFullYear() + 2;

/** Names the library: the person's own when absent, else the project's. */
export class LibraryScopeDto {
  @IsOptional()
  @Transform(blankToUndefined)
  @IsUUID('all', { message: 'The project must be a project id.' })
  project?: string;
}

export class ListItemsDto extends LibraryScopeDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'The page must be a whole number.' })
  @Min(1, { message: 'The page must be 1 or more.' })
  @Max(1000, { message: 'The page must be 1,000 or less.' })
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'The number of papers per page must be a whole number.' })
  @Min(1, { message: 'Ask for at least 1 paper per page.' })
  @Max(LIBRARY_LIMITS.per_page, {
    message: `Ask for at most ${LIBRARY_LIMITS.per_page} papers per page.`,
  })
  per_page?: number;

  @IsOptional()
  @IsIn(ITEM_SORTS, { message: 'Sort by added, year, title, or author.' })
  sort?: ItemSort;

  @IsOptional()
  @IsIn(['asc', 'desc'], { message: 'The order is asc or desc.' })
  order?: 'asc' | 'desc';

  @IsOptional()
  @Transform(blankToUndefined)
  @ValidateIf((_, value) => value !== 'none')
  @IsUUID('all', {
    message: 'The folder must be a folder id, or none for papers in no folder.',
  })
  folder?: string;

  /** With a folder, its subfolders' papers too (at any depth). */
  @IsOptional()
  @Transform(flag)
  @IsBoolean({ message: 'Subfolders must be true or false.' })
  subfolders?: boolean;

  @IsOptional()
  @Transform(list)
  @ArrayMaxSize(20, { message: 'Filter by at most 20 tags.' })
  @IsUUID('all', { each: true, message: 'Each tag must be a tag id.' })
  tags?: string[];

  @IsOptional()
  @IsIn(READ_STATUSES, {
    message: 'The reading state is unread, reading, or read.',
  })
  status?: ReadStatus;

  @IsOptional()
  @Transform(flag)
  @IsBoolean({ message: 'Starred must be true or false.' })
  starred?: boolean;

  @IsOptional()
  @Transform(flag)
  @IsBoolean({ message: 'Has PDF must be true or false.' })
  has_pdf?: boolean;

  @IsOptional()
  @Transform(flag)
  @IsBoolean({ message: 'Matching must be true or false.' })
  matching?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'The first year must be a year, such as 1921.' })
  @Min(FIRST_YEAR, {
    message: `The first year must be ${FIRST_YEAR} or later.`,
  })
  @Max(LAST_YEAR(), { message: 'The first year is too far in the future.' })
  year_from?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'The last year must be a year, such as 1954.' })
  @Min(FIRST_YEAR, { message: `The last year must be ${FIRST_YEAR} or later.` })
  @Max(LAST_YEAR(), { message: 'The last year is too far in the future.' })
  year_to?: number;

  @IsOptional()
  @Transform(trimmed)
  @IsString({ message: 'Search with words.' })
  @MaxLength(300, { message: 'Keep the search under 300 characters.' })
  q?: string;
}

export class SaveItemDto extends LibraryScopeDto {
  @Transform(trimmed)
  @IsString({
    message: 'Say which paper to save: the id paper search gave it.',
  })
  @IsNotEmpty({
    message: 'Say which paper to save: the id paper search gave it.',
  })
  @MaxLength(400, { message: 'That paper id is too long.' })
  paper_id: string;
}

/** A paper a person describes: an upload in a chat, or one typed in. */
export class SaveOwnDto extends LibraryScopeDto {
  @Transform(trimmed)
  @IsString({ message: 'Give the paper a title.' })
  @IsNotEmpty({ message: 'Give the paper a title.' })
  @MaxLength(1000, { message: 'Keep the title under 1,000 characters.' })
  title: string;

  @IsOptional()
  @IsArray({ message: 'Authors are a list of names.' })
  @ArrayMaxSize(200, { message: 'List at most 200 authors.' })
  @IsString({ each: true, message: 'Each author is a name.' })
  @MaxLength(300, {
    each: true,
    message: 'Keep each name under 300 characters.',
  })
  authors?: string[];

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'The year must be a year, such as 1918.' })
  @Min(FIRST_YEAR, { message: `The year must be ${FIRST_YEAR} or later.` })
  @Max(LAST_YEAR(), { message: 'The year is too far in the future.' })
  year?: number;

  @IsOptional()
  @Transform(blankToUndefined)
  @IsString({ message: 'The venue is text.' })
  @MaxLength(500, { message: 'Keep the venue under 500 characters.' })
  venue?: string;

  @IsOptional()
  @Transform(blankToUndefined)
  @IsString({ message: 'The abstract is text.' })
  @MaxLength(20_000, { message: 'Keep the abstract under 20,000 characters.' })
  abstract?: string;

  @IsOptional()
  @Transform(blankToUndefined)
  @IsString({ message: 'The DOI is text, such as 10.1007/BF01464225.' })
  @MaxLength(300, { message: 'That DOI is too long.' })
  doi?: string;

  @IsOptional()
  @Transform(blankToUndefined)
  @IsString({ message: 'The arXiv id is text, such as 2401.01234.' })
  @MaxLength(60, { message: 'That arXiv id is too long.' })
  arxiv_id?: string;

  @IsOptional()
  @IsUUID('all', { message: 'The PDF must be a PDF id.' })
  pdf_id?: string;
}

export class UpdateItemDto {
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsString({ message: 'The note is text.' })
  @MaxLength(LIBRARY_LIMITS.note_chars, {
    message: `Keep the note under ${LIBRARY_LIMITS.note_chars.toLocaleString('en-US')} characters.`,
  })
  note?: string | null;

  @IsOptional()
  @IsIn(READ_STATUSES, {
    message: 'The reading state is unread, reading, or read.',
  })
  read_status?: ReadStatus;

  @IsOptional()
  @IsBoolean({ message: 'Starred is true or false.' })
  starred?: boolean;

  @IsOptional()
  @Transform(trimmed)
  @Matches(KEY_PATTERN, {
    message:
      'A citation key is 1 to 100 characters with no spaces, commas, braces, quotes, or #%~=\\.',
  })
  cite_key?: string;

  @IsOptional()
  @IsArray({ message: 'Folders are a list of folder ids.' })
  @ArrayMaxSize(100, { message: 'A paper can be in at most 100 folders.' })
  @IsUUID('all', { each: true, message: 'Each folder must be a folder id.' })
  folder_ids?: string[];

  @IsOptional()
  @IsArray({ message: 'Tags are a list of tag ids.' })
  @ArrayMaxSize(100, { message: 'A paper can have at most 100 tags.' })
  @IsUUID('all', { each: true, message: 'Each tag must be a tag id.' })
  tag_ids?: string[];
}

/** The details of a paper described by a person (never one the indexes know). A field left out is kept; null clears it. */
export class UpdatePaperDto {
  @IsOptional()
  @Transform(trimmed)
  @IsString({ message: 'Give the paper a title.' })
  @IsNotEmpty({ message: 'Give the paper a title.' })
  @MaxLength(1000, { message: 'Keep the title under 1,000 characters.' })
  title?: string;

  @IsOptional()
  @IsArray({ message: 'Authors are a list of names.' })
  @ArrayMaxSize(200, { message: 'List at most 200 authors.' })
  @IsString({ each: true, message: 'Each author is a name.' })
  @MaxLength(300, {
    each: true,
    message: 'Keep each name under 300 characters.',
  })
  authors?: string[];

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @Type(() => Number)
  @IsInt({ message: 'The year must be a year, such as 1918.' })
  @Min(FIRST_YEAR, { message: `The year must be ${FIRST_YEAR} or later.` })
  @Max(LAST_YEAR(), { message: 'The year is too far in the future.' })
  year?: number | null;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsString({ message: 'The venue is text.' })
  @MaxLength(500, { message: 'Keep the venue under 500 characters.' })
  venue?: string | null;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsString({ message: 'The abstract is text.' })
  @MaxLength(20_000, { message: 'Keep the abstract under 20,000 characters.' })
  abstract?: string | null;
}

export const BULK_ACTIONS = [
  'add_to_folder',
  'remove_from_folder',
  'tag',
  'untag',
  'set_status',
  'star',
  'unstar',
  'remove',
] as const;
export type BulkAction = (typeof BULK_ACTIONS)[number];

export class BulkDto extends LibraryScopeDto {
  @IsIn(BULK_ACTIONS, {
    message: `The action is one of ${BULK_ACTIONS.join(', ')}.`,
  })
  action: BulkAction;

  @IsArray({ message: 'Say which papers: a list of their ids.' })
  @ArrayMinSize(1, { message: 'Choose at least one paper.' })
  @ArrayMaxSize(LIBRARY_LIMITS.bulk, {
    message: `Choose at most ${LIBRARY_LIMITS.bulk} papers at once.`,
  })
  @IsUUID('all', {
    each: true,
    message: 'Each paper must be a library item id.',
  })
  item_ids: string[];

  @ValidateIf(
    (dto: BulkDto) =>
      dto.action === 'add_to_folder' || dto.action === 'remove_from_folder',
  )
  @IsUUID('all', { message: 'Say which folder.' })
  folder_id?: string;

  @ValidateIf((dto: BulkDto) => dto.action === 'tag' || dto.action === 'untag')
  @IsUUID('all', { message: 'Say which tag.' })
  tag_id?: string;

  @ValidateIf((dto: BulkDto) => dto.action === 'set_status')
  @IsIn(READ_STATUSES, {
    message: 'The reading state is unread, reading, or read.',
  })
  read_status?: ReadStatus;
}

export class SavedCheckDto extends LibraryScopeDto {
  @Transform(list)
  @IsArray({ message: 'Give the ids of the papers to check.' })
  @ArrayMinSize(1, { message: 'Give at least one paper id.' })
  @ArrayMaxSize(LIBRARY_LIMITS.saved_check, {
    message: `Check at most ${LIBRARY_LIMITS.saved_check} papers at once.`,
  })
  @IsString({ each: true, message: 'Each paper id is text.' })
  @MaxLength(400, {
    each: true,
    message: 'A paper id is at most 400 characters.',
  })
  ids: string[];
}

/** The same check with the ids in the body, so an id with a comma in it (a DOI may have one) arrives whole. */
export class SavedCheckBodyDto extends LibraryScopeDto {
  @IsArray({ message: 'Give the ids of the papers to check.' })
  @ArrayMinSize(1, { message: 'Give at least one paper id.' })
  @ArrayMaxSize(LIBRARY_LIMITS.saved_check, {
    message: `Check at most ${LIBRARY_LIMITS.saved_check} papers at once.`,
  })
  @IsString({ each: true, message: 'Each paper id is text.' })
  @MaxLength(400, {
    each: true,
    message: 'A paper id is at most 400 characters.',
  })
  ids: string[];
}

export class CreateFolderDto extends LibraryScopeDto {
  @Transform(trimmed)
  @IsString({ message: 'Give the folder a name.' })
  @IsNotEmpty({ message: 'Give the folder a name.' })
  @MaxLength(120, { message: 'Keep the folder name under 120 characters.' })
  name: string;

  @IsOptional()
  @IsUUID('all', { message: 'The parent must be a folder id.' })
  parent_id?: string;
}

export class UpdateFolderDto {
  @IsOptional()
  @Transform(trimmed)
  @IsString({ message: 'Give the folder a name.' })
  @IsNotEmpty({ message: 'Give the folder a name.' })
  @MaxLength(120, { message: 'Keep the folder name under 120 characters.' })
  name?: string;

  /** A folder id to move into, or null for the top level. */
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsUUID('all', {
    message: 'The parent must be a folder id, or null for the top level.',
  })
  parent_id?: string | null;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'The position is a whole number.' })
  @Min(0, { message: 'The position is 0 or more.' })
  @Max(10_000, { message: 'The position is too large.' })
  position?: number;
}

export class CreateTagDto extends LibraryScopeDto {
  @Transform(trimmed)
  @IsString({ message: 'Give the tag a name.' })
  @IsNotEmpty({ message: 'Give the tag a name.' })
  @MaxLength(60, { message: 'Keep the tag name under 60 characters.' })
  name: string;

  @IsOptional()
  @IsIn(TAG_COLORS, {
    message: `The color is one of ${TAG_COLORS.join(', ')}.`,
  })
  color?: TagColor;
}

export class UpdateTagDto {
  @IsOptional()
  @Transform(trimmed)
  @IsString({ message: 'Give the tag a name.' })
  @IsNotEmpty({ message: 'Give the tag a name.' })
  @MaxLength(60, { message: 'Keep the tag name under 60 characters.' })
  name?: string;

  @IsOptional()
  @IsIn(TAG_COLORS, {
    message: `The color is one of ${TAG_COLORS.join(', ')}.`,
  })
  color?: TagColor;
}

export class MergeTagDto {
  @IsUUID('all', { message: 'Say which tag to merge into.' })
  into: string;
}

export class ImportDto extends LibraryScopeDto {
  @IsOptional()
  @IsIn(['bibtex', 'ris', 'csl', 'auto'], {
    message: 'The format is bibtex, ris, csl, or auto.',
  })
  format?: 'bibtex' | 'ris' | 'csl' | 'auto';

  @IsString({ message: 'Send the file’s text.' })
  @IsNotEmpty({ message: 'The file is empty.' })
  @MaxLength(LIBRARY_LIMITS.import_chars, {
    message: `The file is larger than ${LIBRARY_LIMITS.import_chars / 1_000_000} MB. Split it and import the parts.`,
  })
  text: string;

  /** Put every saved paper in this folder. */
  @IsOptional()
  @IsUUID('all', { message: 'The folder must be a folder id.' })
  folder_id?: string;

  /** Give every saved paper this tag. */
  @IsOptional()
  @IsUUID('all', { message: 'The tag must be a tag id.' })
  tag_id?: string;
}

export class ExportDto extends LibraryScopeDto {
  @IsIn(EXPORT_FORMATS, { message: 'The format is bibtex, ris, or csl.' })
  format: ExportFormat;

  /** These papers; without them, the folder; without that, the whole library. */
  @IsOptional()
  @IsArray({ message: 'Papers are a list of library item ids.' })
  @ArrayMaxSize(LIBRARY_LIMITS.items, {
    message: `Export at most ${LIBRARY_LIMITS.items.toLocaleString('en-US')} papers at once.`,
  })
  @IsUUID('all', {
    each: true,
    message: 'Each paper must be a library item id.',
  })
  item_ids?: string[];

  @IsOptional()
  @IsUUID('all', { message: 'The folder must be a folder id.' })
  folder_id?: string;

  /** Include the folder's subfolders. */
  @IsOptional()
  @IsBoolean({ message: 'Subfolders is true or false.' })
  subfolders?: boolean;

  @IsOptional()
  @IsBoolean({ message: 'Abstracts is true or false.' })
  abstracts?: boolean;

  @IsOptional()
  @IsBoolean({ message: 'Notes is true or false.' })
  notes?: boolean;
}
