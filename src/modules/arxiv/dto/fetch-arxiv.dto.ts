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

/** New-style ids such as 2401.01234v2, and old-style ones such as hep-th/9901001. */
export const ARXIV_ID =
  /^([a-z-]+(\.[a-z]{2})?\/\d{7}|\d{4}\.\d{4,5})(v\d+)?$/i;

/** Fetches a paper from arXiv into a chat. The person is the signed-in one, never a field in the body. */
export class FetchArxivDto {
  @IsString({ message: 'Give the arXiv id of the paper, such as 2401.01234.' })
  @Matches(ARXIV_ID, {
    message: 'That is not an arXiv id. Use one such as 2401.01234.',
  })
  arxivId: string;

  @IsUUID('all', { message: 'Say which chat to add the paper to.' })
  chatId: string;
}

export class SearchArxivDto {
  @IsString({ message: 'Type something to search for.' })
  @IsNotEmpty({ message: 'Type something to search for.' })
  @MaxLength(300, { message: 'Keep the search under 300 characters.' })
  query: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'maxResults must be a whole number.' })
  @Min(1, { message: 'maxResults must be at least 1.' })
  @Max(20, { message: 'maxResults can be at most 20.' })
  maxResults?: number;
}

export interface ArxivSearchResult {
  id: string;
  title: string;
  summary: string;
  authors: string[];
  published: string;
  pdfUrl: string;
}
