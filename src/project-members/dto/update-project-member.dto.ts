import { IsIn, IsOptional } from 'class-validator';
import {
  PROJECT_MEMBER_ROLES,
  PROJECT_MEMBER_STATUSES,
  type ProjectMemberRole,
  type ProjectMemberStatus,
} from '../../common/access/project-access';

export class UpdateProjectMemberDto {
  @IsOptional()
  @IsIn(PROJECT_MEMBER_ROLES, {
    message: 'The role must be viewer, editor, or admin.',
  })
  role?: ProjectMemberRole;

  @IsOptional()
  @IsIn(PROJECT_MEMBER_STATUSES, {
    message: 'The status must be active or inactive.',
  })
  status?: ProjectMemberStatus;
}
