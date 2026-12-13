import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request } from 'express';
import { AuditService } from '../audit/audit.service';
import { PrismaService } from '../prisma/prisma.service';
import { isRootAdmin, ROOT_ADMIN_ONLY } from '../common/root-admin.guard';
import { isAdminOrigin } from './admin-origin';

/** The operator making a request, as AdminGuard puts it on the request. */
export interface AdminActor {
  id: string;
  email: string;
  username: string;
  full_name: string;
  /** The session the token belongs to (null only for tokens minted outside production). */
  session_id: string | null;
  /** root: the address in ADMIN_EMAIL, who alone grants and revokes administrators and changes who may sign up; admin: granted by the root administrator. */
  role: 'root' | 'admin';
}

export type AdminRequest = Request & {
  user?: Partial<AdminActor>;
  admin: AdminActor;
};

/** The sentence a granted administrator gets for what only the root administrator may do. */
export const ROOT_ONLY_IN_PANEL =
  'Only the root administrator can do that: granting and revoking administrators, changing who may sign up, and turning Platform AI on or off.';

/**
 * Lets a request through to the operators' routes only when it comes from an administrator: the root administrator (the signed-in person whose address equals ADMIN_EMAIL, read from the database on every request by the sign-in guard, so changing the setting or the account's address takes effect at once) or a person the root administrator granted the panel to (`users.admin_granted_at`, read on every request, so a revoke takes effect at once), and, when it comes from a browser, from the admin host (or localhost outside production). Everyone else gets 403 with the same sentence, and the attempt is written to the audit log. It runs after the global sign-in guard, so an unsigned request has already been answered 401.
 */
@Injectable()
export class AdminGuard implements CanActivate {
  constructor(
    private readonly config: ConfigService,
    private readonly audit: AuditService,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AdminRequest>();
    // An operator's answer is never kept by a browser or a shared cache, refused or not.
    context
      .switchToHttp()
      .getResponse<{ setHeader?: (name: string, value: string) => void }>()
      .setHeader?.('Cache-Control', 'no-store');
    const user = request.user;
    const origin = request.headers?.origin;
    const root = isRootAdmin(
      user?.email,
      this.config.get<string>('ADMIN_EMAIL'),
    );
    const granted =
      !root && user?.id
        ? await this.prisma.user
            .findUnique({
              where: { id: user.id },
              select: { admin_granted_at: true, suspended_at: true },
            })
            .then((row) => Boolean(row?.admin_granted_at && !row.suspended_at))
            .catch(() => false)
        : false;
    const allowed =
      (root || granted) &&
      isAdminOrigin(typeof origin === 'string' ? origin : undefined);
    if (!allowed || !user?.id || !user.email) {
      void this.audit.record({
        actor:
          user?.id && user.email ? { id: user.id, email: user.email } : null,
        action: 'admin.access_refused',
        target: {
          type: 'admin',
          id: null,
          label: `${request.method} ${(request.route as { path?: string } | undefined)?.path ?? request.path}`,
        },
        details: { origin: typeof origin === 'string' ? origin : null },
        outcome: 'refused',
        risk: 'medium',
        req: request,
      });
      throw new ForbiddenException(ROOT_ADMIN_ONLY);
    }
    request.admin = {
      id: user.id,
      email: user.email,
      username: user.username ?? '',
      full_name: user.full_name ?? '',
      session_id: user.session_id ?? null,
      role: root ? 'root' : 'admin',
    };
    return true;
  }
}
