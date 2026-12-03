import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
} from '@nestjs/common';
import { DICTATION_PER_HOUR, DICTATION_PER_MINUTE } from './speech.limits';

/** The per-person limit on dictation, as a guard so it is settled before the clip is read off the wire: a person past it uploads nothing. It runs after the global sign-in guard, so the person is known. */
@Injectable()
export class DictationRateGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context
      .switchToHttp()
      .getRequest<{ user?: { id?: string } }>();
    const userId = request.user?.id;
    if (!userId) return true;
    for (const limit of [DICTATION_PER_MINUTE, DICTATION_PER_HOUR]) {
      const taken = limit.take(userId);
      if (!taken.ok)
        throw new HttpException(
          {
            message: `Dictation is paused for ${taken.retryAfter} seconds`,
            code: 'rate_limited',
            retry_after: taken.retryAfter,
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
    }
    return true;
  }
}
