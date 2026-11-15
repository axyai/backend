/**
 * What a suspended account is told, in one place: at every step of signing in (before any code is mailed), when it refreshes, and on any request with a token it still holds. The reason an administrator gave stays in the panel and the audit log; the person is told plainly that the account is suspended and where to write.
 */
import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { siteDomain } from '../common/site';

export const supportEmail = () => `contact@${siteDomain()}`;

export const suspendedBody = (status: 401 | 403) => ({
  statusCode: status,
  code: 'account_suspended' as const,
  support: supportEmail(),
  message: `This account is suspended, so it cannot sign in. To ask about it, write to ${supportEmail()}.`,
});

/** At sign-in and refresh: 403, so the page shows the sentence rather than asking for a code. */
export class AccountSuspended extends ForbiddenException {
  constructor() {
    super(suspendedBody(403));
  }
}

/** On a request with a token the account still holds: 401, so the page leaves the app. */
export class SuspendedToken extends UnauthorizedException {
  constructor() {
    super(suspendedBody(401));
  }
}
