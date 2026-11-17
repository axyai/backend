import {
  IsBoolean,
  IsEmail,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';

/** Invites someone to a chat by email. The inviter is the signed-in person, never a field in the body. */
export class InviteChatParticipantDto {
  @IsUUID('all', { message: 'Say which chat to invite the person to.' })
  chat_id: string;

  @IsEmail({}, { message: 'Enter a valid email address.' })
  @MaxLength(254, { message: 'That email address is too long.' })
  email: string;

  @IsOptional()
  @IsString({ message: 'The note must be text.' })
  @MaxLength(500, { message: 'Keep the note under 500 characters.' })
  message?: string;

  @IsOptional()
  @IsBoolean({ message: 'cancelExisting must be true or false.' })
  cancelExisting?: boolean;
}
