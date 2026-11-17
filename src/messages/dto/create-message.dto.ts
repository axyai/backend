import {
  IsBoolean,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';

/** The roles a browser may store: only its person's own messages. Replies are written by the server alone (the streamed chat, a fusion, a research run), so a reply's text and the records stored in it (```fusion, ```grounding, ```research) are always the server's; system messages are never accepted from a request. */
export const CLIENT_MESSAGE_ROLES = ['user'] as const;
export type ClientMessageRole = (typeof CLIENT_MESSAGE_ROLES)[number];

export const MAX_MESSAGE_LENGTH = 200_000;

/** The body of `POST /chats/:id/messages`, where the chat comes from the address. The author is always the signed-in person. */
export class CreateChatMessageDto {
  @IsString({ message: 'Write a message before sending it.' })
  @IsNotEmpty({ message: 'Write a message before sending it.' })
  @MaxLength(MAX_MESSAGE_LENGTH, {
    message: 'Keep a message under 200,000 characters.',
  })
  content: string;

  @IsOptional()
  @IsIn(CLIENT_MESSAGE_ROLES, {
    message:
      'A message from the page is stored as "user"; replies are written by the server.',
  })
  role?: ClientMessageRole;

  @IsOptional()
  @IsBoolean({ message: 'has_files must be true or false.' })
  has_files?: boolean;

  @IsOptional()
  @IsBoolean({ message: 'has_panel_references must be true or false.' })
  has_panel_references?: boolean;
}

/** The body of `POST /messages`, which names the chat in the body. */
export class CreateMessageDto extends CreateChatMessageDto {
  @IsUUID('all', { message: 'Say which chat the message belongs to.' })
  chat_id: string;
}
