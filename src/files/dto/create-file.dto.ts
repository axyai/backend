import {
  IsInt,
  IsNotEmpty,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

/** For the file library once it is built; no route accepts it yet. The uploader will come from the signed-in person, never from the body. */
export class CreateFileDto {
  @IsString({ message: 'Give the file a name.' })
  @IsNotEmpty({ message: 'Give the file a name.' })
  @MaxLength(255, { message: 'Keep the file name under 255 characters.' })
  name: string;

  @IsString({ message: 'Say what kind of file it is.' })
  @MaxLength(127, { message: 'That file type is too long.' })
  type: string;

  @IsInt({ message: 'The file size must be a whole number of bytes.' })
  @Min(1, { message: 'The file is empty.' })
  @Max(52_428_800, { message: 'Files can be at most 50 MB.' })
  size: number;

  @IsString({ message: 'Upload the file first, then send its key.' })
  @MaxLength(1024, { message: 'That storage key is too long.' })
  url: string;
}
