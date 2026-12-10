import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  ValidateNested,
} from 'class-validator';

export const COMPILE_ENGINES = ['pdflatex', 'xelatex', 'lualatex'] as const;
export type CompileEngine = (typeof COMPILE_ENGINES)[number];

/** One file of the document to compile. */
export class CompileFileDto {
  // A relative path made of ordinary name characters: no leading slash, no "..", no backslash, so a file can only land inside the compile's own folder.
  @IsString({ message: 'Give each file a path, such as main.tex.' })
  @MaxLength(200, { message: 'Keep each file path under 200 characters.' })
  @Matches(/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[\w .\-/]+$/, {
    message:
      'A file path can use letters, numbers, spaces, dots, dashes, underscores, and forward slashes, and cannot start with a slash or contain "..".',
  })
  path: string;

  @IsString({ message: 'Each file needs its content as text.' })
  @MaxLength(2_000_000, {
    message: 'One of the files is too large to compile (the limit is 2 MB).',
  })
  content: string;

  @IsOptional()
  @IsIn(['base64'], {
    message: 'The only encoding a file can declare is base64.',
  })
  encoding?: 'base64';
}

/** A request to compile a LaTeX document: its files, which one is the main file, and the engine. */
export class CompileDto {
  @IsArray({ message: 'Send the files to compile as a list.' })
  @ArrayMinSize(1, { message: 'Add at least one file to compile.' })
  @ArrayMaxSize(50, { message: 'A compile can have at most 50 files.' })
  @ValidateNested({ each: true })
  @Type(() => CompileFileDto)
  files: CompileFileDto[];

  @IsOptional()
  @IsString({ message: 'Name the main file, such as main.tex.' })
  @MaxLength(200, { message: 'Keep the main file path under 200 characters.' })
  mainFile?: string;

  @IsOptional()
  @IsIn(COMPILE_ENGINES, {
    message: 'Choose pdflatex, xelatex, or lualatex as the engine.',
  })
  engine?: CompileEngine;
}
