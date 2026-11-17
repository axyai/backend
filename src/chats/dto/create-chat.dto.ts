import {
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';

/** The owner of a new chat is always the signed-in person, so there is no field for it. */
export class CreateChatDto {
  @IsString({ message: 'Give the chat a title.' })
  @IsNotEmpty({ message: 'Give the chat a title.' })
  @MaxLength(200, { message: 'Keep the title under 200 characters.' })
  title: string;

  @IsOptional()
  @IsUUID('all', { message: 'project_id must be a project id.' })
  project_id?: string;

  @IsOptional()
  @IsString({ message: 'model_id must be text.' })
  @MaxLength(100, { message: 'Keep model_id under 100 characters.' })
  model_id?: string;

  @IsOptional()
  @IsString({ message: 'model_version must be text.' })
  @MaxLength(50, { message: 'Keep model_version under 50 characters.' })
  model_version?: string;
}
