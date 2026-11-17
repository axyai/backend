import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsUUID, Max, Min } from 'class-validator';

/** The query of `GET /messages`. A chat is required, so the route can never list messages from every chat. */
export class ListMessagesQuery {
  @IsUUID('all', { message: 'Say which chat to list messages from.' })
  chatId: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'limit must be a whole number.' })
  @Min(1, { message: 'limit must be at least 1.' })
  @Max(200, { message: 'limit can be at most 200.' })
  limit?: number;

  @IsOptional()
  @IsUUID('all', { message: 'before must be a message id.' })
  before?: string;

  @IsOptional()
  @IsUUID('all', { message: 'after must be a message id.' })
  after?: string;
}
