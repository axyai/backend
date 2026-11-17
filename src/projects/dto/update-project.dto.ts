import { PartialType } from '@nestjs/mapped-types';
import { IsBoolean, IsOptional } from 'class-validator';
import { CreateProjectDto } from './create-project.dto';

/** Every field is optional. The owner, the counters, and the dates are never set from a request. */
export class UpdateProjectDto extends PartialType(CreateProjectDto) {
  @IsOptional()
  @IsBoolean({ message: 'is_archived must be true or false.' })
  is_archived?: boolean;
}
