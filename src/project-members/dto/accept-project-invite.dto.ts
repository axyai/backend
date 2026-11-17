import { IsString, Matches } from 'class-validator';

/** Accepts a project invitation for the signed-in person. */
export class AcceptProjectInviteDto {
  @IsString({ message: 'Open the invitation link from your email again.' })
  @Matches(/^[a-f0-9]{48}$/, {
    message:
      'That invitation link is not complete. Open it from your email again.',
  })
  token: string;
}
