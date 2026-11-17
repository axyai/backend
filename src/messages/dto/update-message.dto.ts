import { IsNotEmpty, IsString, MaxLength } from 'class-validator';
import { MAX_MESSAGE_LENGTH } from './create-message.dto';

/** Only the text of a message can change; its chat, author, and role are fixed when it is written. */
export class UpdateMessageDto {
  @IsString({ message: 'Write the new text of the message.' })
  @IsNotEmpty({ message: 'Write the new text of the message.' })
  @MaxLength(MAX_MESSAGE_LENGTH, {
    message: 'Keep a message under 200,000 characters.',
  })
  content: string;
}
