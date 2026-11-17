import { IsIn, IsOptional, IsUUID } from 'class-validator';
import {
  PROJECT_MEMBER_ROLES,
  type ProjectMemberRole,
} from '../../common/access/project-access';

/** Adds an existing account to a project directly. Who is adding them comes from the signed-in person, never from the body. */
export class CreateProjectMemberDto {
  @IsUUID('all', { message: 'Say which project to add the person to.' })
  project_id: string;

  @IsUUID('all', { message: 'Say which person to add.' })
  user_id: string;

  @IsOptional()
  @IsIn(PROJECT_MEMBER_ROLES, {
    message: 'The role must be viewer, editor, or admin.',
  })
  role?: ProjectMemberRole;
}
