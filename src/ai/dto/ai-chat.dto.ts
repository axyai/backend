import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateBy,
  ValidateNested,
} from 'class-validator';

export const AI_PROVIDERS = ['openai', 'anthropic'] as const;
export type AIProviderName = (typeof AI_PROVIDERS)[number];

/** Text, or a list of content blocks as the AI SDK takes them. */
function IsMessageContent() {
  return ValidateBy({
    name: 'isMessageContent',
    validator: {
      validate: (value: unknown) =>
        typeof value === 'string' ||
        (Array.isArray(value) &&
          value.length <= 100 &&
          value.every((block) => typeof block === 'object' && block !== null)),
      defaultMessage: () =>
        'Each message needs its content as text or a list of content blocks.',
    },
  });
}

export class AIChatMessageDto {
  @IsIn(['user', 'assistant', 'system'], {
    message: 'Each message must have the role user, assistant, or system.',
  })
  role: 'user' | 'assistant' | 'system';

  @IsMessageContent()
  content: string | Record<string, unknown>[];
}

/** The body of `POST /ai/chat`. The server's own key is always used, so there is no key field; the model must be one the server knows. */
export class AIChatDto {
  @IsArray({ message: 'Send the conversation as a list of messages.' })
  @ArrayMinSize(1, { message: 'Send at least one message.' })
  @ArrayMaxSize(500, { message: 'Send at most 500 messages at once.' })
  @ValidateNested({ each: true })
  @Type(() => AIChatMessageDto)
  messages: AIChatMessageDto[];

  @IsOptional()
  @IsIn(AI_PROVIDERS, { message: 'The provider must be openai or anthropic.' })
  provider?: AIProviderName;

  @IsOptional()
  @IsString({ message: 'The model must be a model id.' })
  @MaxLength(100, { message: 'That model id is too long.' })
  model?: string;

  @IsOptional()
  @IsUUID('all', { message: 'chatId must be a chat id.' })
  chatId?: string;
}
