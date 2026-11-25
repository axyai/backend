import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

export class AxdocParagraphDto {
  @IsString({ message: 'Each paragraph needs an id.' })
  @MaxLength(200, { message: 'A paragraph id is too long.' })
  id: string;

  @IsString({ message: 'Each paragraph needs its text.' })
  content: string;

  @IsBoolean({ message: 'edited must be true or false.' })
  edited: boolean;

  @IsOptional()
  @IsString({ message: 'originalContent must be text.' })
  originalContent?: string;
}

export class AxdocPageDto {
  @IsInt({ message: 'Each page needs a page number.' })
  @Min(1, { message: 'Page numbers start at 1.' })
  pageNumber: number;

  @IsString({ message: 'Each page needs its text.' })
  markdown: string;

  @IsArray({ message: 'Each page needs a list of paragraphs.' })
  @ArrayMaxSize(20000, { message: 'A page has too many paragraphs.' })
  @ValidateNested({ each: true })
  @Type(() => AxdocParagraphDto)
  paragraphs: AxdocParagraphDto[];
}

/** The edited text of a PDF, stored next to the PDF as an .axdoc.json file. */
export class SaveParsedMarkdownDto {
  @IsOptional()
  @IsString({ message: 'pdfId must be text.' })
  @MaxLength(100, { message: 'pdfId is too long.' })
  pdfId?: string;

  @IsOptional()
  @IsInt({ message: 'version must be a whole number.' })
  version?: number;

  @IsOptional()
  @IsString({ message: 'extractedAt must be a date in text form.' })
  @MaxLength(100, { message: 'extractedAt is too long.' })
  extractedAt?: string;

  @IsArray({ message: 'Send the pages of the document as a list.' })
  @ArrayMaxSize(5000, { message: 'A document can have at most 5,000 pages.' })
  @ValidateNested({ each: true })
  @Type(() => AxdocPageDto)
  pages: AxdocPageDto[];
}

/** Which pages to extract text from. */
export class ExtractPagesDto {
  @IsArray({ message: 'Send the page numbers as a list.' })
  @ArrayMaxSize(5000, { message: 'Ask for at most 5,000 pages at once.' })
  @IsInt({ each: true, message: 'Page numbers must be whole numbers.' })
  @Min(1, { each: true, message: 'Page numbers start at 1.' })
  pageNumbers: number[];
}
