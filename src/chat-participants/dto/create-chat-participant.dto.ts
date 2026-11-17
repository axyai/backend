import { IsUUID } from 'class-validator';

/** Adds an existing account to a chat directly. Who is adding them comes from the signed-in person, never from the body. */
export class CreateChatParticipantDto {
  @IsUUID('all', { message: 'Say which chat to add the person to.' })
  chat_id: string;

  @IsUUID('all', { message: 'Say which person to add.' })
  user_id: string;
}
