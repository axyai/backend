import { IsUUID } from 'class-validator';

/** The query of the routes that list a project's members or invitations. */
export class ProjectIdQuery {
  @IsUUID('all', { message: 'Say which project with projectId.' })
  projectId: string;
}
