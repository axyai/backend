import { Transform } from 'class-transformer';
import {
  IsEmail,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';

export const CONTACT_TOPICS = [
  'question',
  'support',
  'plans',
  'other',
] as const;
export type ContactTopic = (typeof CONTACT_TOPICS)[number];

const trimmed = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

/** A message from the site's contact form. */
export class ContactDto {
  @IsOptional()
  @IsIn(CONTACT_TOPICS, {
    message: 'Choose what the message is about from the list.',
  })
  topic?: ContactTopic;

  @Transform(trimmed)
  @IsString({ message: 'Enter your name, so we know who is writing.' })
  @MinLength(1, { message: 'Enter your name, so we know who is writing.' })
  @MaxLength(120, { message: 'Keep your name under 120 characters.' })
  name: string;

  @Transform(trimmed)
  @IsEmail(
    {},
    {
      message:
        'That address is missing something. Check it, for example you@example.com.',
    },
  )
  @MaxLength(254, { message: 'That email address is too long.' })
  email: string;

  @Transform(trimmed)
  @IsString({ message: 'Write your message.' })
  @MinLength(10, { message: 'Write a little more, so we can help.' })
  @MaxLength(4000, { message: 'Keep your message under 4,000 characters.' })
  message: string;

  // A field no person sees or fills. A program that fills every field gives itself away here, and its message is dropped without telling it.
  @IsOptional()
  @IsString()
  @MaxLength(200)
  website?: string;
}
