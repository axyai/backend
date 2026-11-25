import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  registerDecorator,
  type ValidationArguments,
} from 'class-validator';
import {
  PAPER_SOURCES,
  type PaperSort,
  type PaperSourceId,
} from '../paper.types';

export const MAX_PAGE = 40;
export const MAX_PER_PAGE = 25;
export const DEFAULT_PER_PAGE = 10;
const FIRST_YEAR = 1600;
const lastYear = () => new Date().getUTCFullYear() + 1;

const trimmed = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/** "true", "1", and "yes" mean yes; "false", "0", "no", and nothing mean no; anything else is left for the validator to refuse. */
const flag = ({ value }: { value: unknown }) => {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'string') return value;
  const text = value.trim().toLowerCase();
  if (['true', '1', 'yes'].includes(text)) return true;
  if (['false', '0', 'no'].includes(text)) return false;
  return value;
};

/** `source=arxiv,pubmed` (or the parameter repeated) as a list without repeats. */
const sourceList = ({ value }: { value: unknown }) => {
  if (value === undefined || value === null || value === '') return undefined;
  const parts = (Array.isArray(value) ? value : [value])
    .flatMap((entry: unknown) =>
      typeof entry === 'string' ? entry.split(',') : [],
    )
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  return [...new Set(parts)];
};

/** Refuses a last year before the first year. */
function NotBefore(field: string, message: string) {
  return (target: object, propertyName: string) =>
    registerDecorator({
      name: 'notBefore',
      target: target.constructor,
      propertyName,
      options: { message },
      validator: {
        validate(value: unknown, args: ValidationArguments) {
          const start = (args.object as Record<string, unknown>)[field];
          return (
            typeof value !== 'number' ||
            typeof start !== 'number' ||
            value >= start
          );
        },
      },
    });
}

export class SearchPapersDto {
  @Transform(trimmed)
  @IsString({ message: 'Type something to search for.' })
  @IsNotEmpty({ message: 'Type something to search for.' })
  @MaxLength(300, { message: 'Keep the search under 300 characters.' })
  q: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'The page must be a whole number.' })
  @Min(1, { message: 'The page must be 1 or more.' })
  @Max(MAX_PAGE, {
    message: `Only the first ${MAX_PAGE} pages can be shown. Narrow the search instead.`,
  })
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'The number of results per page must be a whole number.' })
  @Min(1, { message: 'Ask for at least 1 result per page.' })
  @Max(MAX_PER_PAGE, {
    message: `Ask for at most ${MAX_PER_PAGE} results per page.`,
  })
  per_page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'The first year must be a year, such as 1998.' })
  @Min(FIRST_YEAR, {
    message: `The first year must be ${FIRST_YEAR} or later.`,
  })
  @Max(lastYear(), { message: 'The first year cannot be in the future.' })
  year_from?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'The last year must be a year, such as 2024.' })
  @Min(FIRST_YEAR, { message: `The last year must be ${FIRST_YEAR} or later.` })
  @Max(lastYear(), { message: 'The last year cannot be in the future.' })
  @NotBefore('year_from', 'The last year must not be before the first year.')
  year_to?: number;

  @IsOptional()
  @Transform(flag)
  @IsBoolean({ message: 'Open access must be true or false.' })
  open_access?: boolean;

  @IsOptional()
  @Transform(sourceList)
  @ArrayMaxSize(PAPER_SOURCES.length, { message: 'Name each source once.' })
  @IsIn(PAPER_SOURCES, {
    each: true,
    message: `Sources are ${PAPER_SOURCES.join(', ')}.`,
  })
  source?: PaperSourceId[];

  @IsOptional()
  @IsIn(['relevance', 'recent', 'cited'], {
    message: 'Sort by relevance, recent, or cited.',
  })
  sort?: PaperSort;
}

export class LookupPaperDto {
  @Transform(trimmed)
  @IsString({ message: 'Give a DOI, an arXiv id, or a PubMed id.' })
  @IsNotEmpty({ message: 'Give a DOI, an arXiv id, or a PubMed id.' })
  @MaxLength(400, { message: 'That identifier is too long.' })
  id: string;
}
