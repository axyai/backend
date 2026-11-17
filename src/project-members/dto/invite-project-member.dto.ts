import { IsEmail, IsIn, IsOptional, IsUUID, MaxLength } from 'class-validator';
import {
  PROJECT_MEMBER_ROLES,
  type ProjectMemberRole,
} from '../../common/access/project-access';

/** Invites someone to a project by email. The inviter is the signed-in person, never a field in the body. */
export class InviteProjectMemberDto {
  @IsUUID('all', { message: 'Say which project to invite the person to.' })
  project_id: string;

  @IsEmail({}, { message: 'Enter a valid email address.' })
  @MaxLength(254, { message: 'That email address is too long.' })
  email: string;

  @IsOptional()
  @IsIn(PROJECT_MEMBER_ROLES, {
    message: 'The role must be viewer, editor, or admin.',
  })
  role?: ProjectMemberRole;
}
