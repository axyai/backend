import { IsUUID } from 'class-validator';

/** The query of the routes that list a chat's participants or invitations. */
export class ChatIdQuery {
  @IsUUID('all', { message: 'Say which chat with chatId.' })
  chatId: string;
}
