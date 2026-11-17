import {
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';

/** The owner of a new project is always the signed-in person, so there is no field for it. */
export class CreateProjectDto {
  @IsString({ message: 'Give the project a title.' })
  @IsNotEmpty({ message: 'Give the project a title.' })
  @MaxLength(200, { message: 'Keep the title under 200 characters.' })
  title: string;

  @IsString({ message: 'Describe the project in a sentence or two.' })
  @MaxLength(5000, { message: 'Keep the description under 5,000 characters.' })
  description: string;

  @IsOptional()
  @IsString({ message: 'Instructions must be text.' })
  @MaxLength(20000, {
    message: 'Keep the instructions under 20,000 characters.',
  })
  instructions?: string;

  @IsOptional()
  @IsString({ message: 'The GitHub address must be text.' })
  @Matches(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/?$/, {
    message:
      'Give the GitHub repository as https://github.com/owner/repository.',
  })
  github_repo_url?: string;

  @IsOptional()
  @IsString({ message: 'The Google Drive folder id must be text.' })
  @Matches(/^[\w-]{1,200}$/, {
    message: 'That does not look like a Google Drive folder id.',
  })
  gdrive_folder_id?: string;
}
