/**
 * Lets a route through only for the root administrator: the signed-in person whose email equals ADMIN_EMAIL, compared without regard to case. With ADMIN_EMAIL unset, nobody passes. This guard is the stand-in until the admin module is ported; it runs after the global sign-in guard, so the person is already known.
 */
import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export const ROOT_ADMIN_ONLY = 'Only the administrator can do that.';

/** Whether `email` is the root administrator's, given ADMIN_EMAIL as `adminEmail`. */
export function isRootAdmin(
  email: string | null | undefined,
  adminEmail: string | null | undefined,
): boolean {
  const admin = (adminEmail ?? '').trim().toLowerCase();
  const person = (email ?? '').trim().toLowerCase();
  return admin.length > 0 && person.length > 0 && person === admin;
}

@Injectable()
export class RootAdminGuard implements CanActivate {
  constructor(private readonly config: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context
      .switchToHttp()
      .getRequest<{ user?: { email?: string } }>();
    if (!isRootAdmin(request.user?.email, this.config.get('ADMIN_EMAIL')))
      throw new ForbiddenException(ROOT_ADMIN_ONLY);
    return true;
  }
}
