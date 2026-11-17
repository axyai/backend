import {
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';

/** What a chat's members may change. `project_id` may be null to take the chat out of its project; the owner and the counters are never set from a request. */
export class UpdateChatDto {
  @IsOptional()
  @IsString({ message: 'Give the chat a title.' })
  @IsNotEmpty({ message: 'Give the chat a title.' })
  @MaxLength(200, { message: 'Keep the title under 200 characters.' })
  title?: string;

  @IsOptional()
  @IsUUID('all', { message: 'project_id must be a project id.' })
  project_id?: string | null;

  @IsOptional()
  @IsString({ message: 'model_id must be text.' })
  @MaxLength(100, { message: 'Keep model_id under 100 characters.' })
  model_id?: string;

  @IsOptional()
  @IsString({ message: 'model_version must be text.' })
  @MaxLength(50, { message: 'Keep model_version under 50 characters.' })
  model_version?: string;
}
