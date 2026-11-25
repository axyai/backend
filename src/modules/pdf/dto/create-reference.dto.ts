import {
  IsInt,
  IsNotEmpty,
  IsString,
  IsUUID,
  MaxLength,
  Min,
} from 'class-validator';

/** Links a highlight to a message in the same chat. */
export class CreateReferenceDto {
  @IsUUID('all', { message: 'Say which message the reference is in.' })
  messageId: string;

  @IsUUID('all', { message: 'Say which highlight the reference points to.' })
  highlightId: string;

  @IsString({ message: 'Give the text of the reference.' })
  @IsNotEmpty({ message: 'Give the text of the reference.' })
  @MaxLength(20000, {
    message: 'Keep a reference under 20,000 characters.',
  })
  referenceText: string;

  @IsInt({ message: 'The position must be a whole number.' })
  @Min(0, { message: 'The position cannot be negative.' })
  position: number;
}
