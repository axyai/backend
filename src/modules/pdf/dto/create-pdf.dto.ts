import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsNotEmpty,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { MAX_UPLOAD_BYTES } from '../../storage/dto/presigned-url.dto';

/** Records a PDF the browser has just uploaded. The key must be one the server issued to this person for this chat; the uploader and the stored address are set by the server. PDFs from arXiv and DOI have their own routes. */
export class CreatePDFDto {
  @IsUUID('all', { message: 'Say which chat the PDF belongs to.' })
  chatId: string;

  @IsString({ message: 'Give the PDF a file name.' })
  @IsNotEmpty({ message: 'Give the PDF a file name.' })
  @MaxLength(255, { message: 'Keep the file name under 255 characters.' })
  fileName: string;

  @Type(() => Number)
  @IsInt({ message: 'The file size must be a whole number of bytes.' })
  @Min(1, { message: 'The file is empty.' })
  @Max(MAX_UPLOAD_BYTES, { message: 'Files can be at most 200 MB.' })
  fileSize: number;

  @IsString({ message: 'Upload the file first, then send the key you got.' })
  @IsNotEmpty({ message: 'Upload the file first, then send the key you got.' })
  @MaxLength(1024, { message: 'That storage key is too long.' })
  s3Key: string;

  @IsIn(['upload'], { message: 'The source type must be "upload".' })
  sourceType: 'upload';
}

/** What the server itself records for a PDF, whichever route it came from. Not a request body. */
export interface NewPdfRecord {
  chatId: string;
  fileName: string;
  fileSize: number;
  s3Key: string;
  /** How it came in: uploaded, fetched by its arXiv id or DOI, or read from a linked source at a provider or a Zotero attachment (connections/). */
  sourceType:
    | 'upload'
    | 'arxiv'
    | 'doi'
    | 'github'
    | 'drive'
    | 'dropbox'
    | 'onedrive'
    | 'zotero'
    | 'test';
  arxivId?: string;
  doi?: string;
  uploadedBy: string;
  /** The file's bytes when the server already holds them (arXiv, DOI), so reading its text does not download it again. */
  bytes?: Buffer;
}
