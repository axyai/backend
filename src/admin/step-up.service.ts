import {
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
} from '@nestjs/common';
import { createHash } from 'crypto';
import { TwoFactorService } from '../auth/two-factor.service';
import { PrismaService } from '../prisma/prisma.service';

/** How long one confirmation covers sensitive actions, for the session that gave it. */
export const CONFIRMATION_MS = 5 * 60_000;
/** Wrong codes allowed in a window before confirming is refused for the rest of it. */
const MAX_WRONG = 5;
const WRONG_WINDOW_MS = 15 * 60_000;
/** A code is good for about 90 seconds (one time step either side); once used it is refused for that long. */
const CODE_MEMORY_MS = 120_000;

export interface StepUpSubject {
  id: string;
  /** The session the token belongs to; null only for tokens minted outside production. */
  session_id: string | null;
}

export type StepUpRefusal = 'two_factor_required' | 'confirm_required';

/** The answer a sensitive route gives without a fresh confirmation: a sentence, and a code the panel reads to open the right prompt. */
export class StepUpRequired extends ForbiddenException {
  constructor(code: StepUpRefusal) {
    super({
      statusCode: 403,
      code,
      message:
        code === 'two_factor_required'
          ? 'Turn on two-factor sign-in for this account in Settings, then confirm with its code to do this.'
          : 'Confirm with a code from your authenticator app to do this.',
    });
  }
}

const hashCode = (code: string) =>
  createHash('sha256').update(code).digest('hex');

/**
 * The fresh confirmation sensitive operator actions need (deleting or suspending an account, resetting someone's two-factor, granting administrators, changing a plan override or who may sign up, turning Platform AI on or off): a code from the administrator's own authenticator app, given within the last five minutes, by the same session. The confirmation is kept on the session's row (`user_sessions.step_up_until`), so a restart or a second server copy keeps it and ending the session ends it; the count of wrong codes and the last code used are kept on the person's security row, so they hold across copies too. Only a token without a session (outside production) is confirmed in this process's memory. An account without two-factor sign-in cannot confirm, so it cannot do these things from the panel at all. A code is accepted once (checked and spent in one conditional update); five wrong codes in fifteen minutes stop confirming for the rest of that window.
 */
@Injectable()
export class StepUpService {
  /** Confirmations of tokens without a session (outside production only), by person. */
  private readonly sessionless = new Map<string, number>();
  /** The clock, replaced in tests. */
  now: () => number = () => Date.now();

  constructor(
    private readonly prisma: PrismaService,
    private readonly twoFactor: TwoFactorService,
  ) {}

  /** When the current confirmation runs out, or null when there is none. */
  async confirmedUntil(subject: StepUpSubject): Promise<Date | null> {
    const now = this.now();
    if (!subject.session_id) {
      const until = this.sessionless.get(subject.id);
      return until && until > now ? new Date(until) : null;
    }
    const row = await this.prisma.userSession.findFirst({
      where: { id: subject.session_id, user_id: subject.id },
      select: { step_up_until: true },
    });
    const until = row?.step_up_until?.getTime() ?? 0;
    return until > now ? new Date(until) : null;
  }

  async twoFactorEnabled(personId: string): Promise<boolean> {
    const security = await this.prisma.userSecurity.findUnique({
      where: { user_id: personId },
      select: { two_factor_enabled: true, two_factor_secret: true },
    });
    return !!(security?.two_factor_enabled && security.two_factor_secret);
  }

  /** Checks a six-digit authenticator code and, when it is right, opens a five-minute confirmation for this session. Throws with a sentence when it is not. */
  async confirm(subject: StepUpSubject, code: string): Promise<Date> {
    const now = this.now();
    const security = await this.prisma.userSecurity.findUnique({
      where: { user_id: subject.id },
      select: {
        two_factor_enabled: true,
        two_factor_secret: true,
        step_up_wrong: true,
        step_up_wrong_until: true,
      },
    });
    const windowOpen = (security?.step_up_wrong_until?.getTime() ?? 0) > now;
    const wrongSoFar = windowOpen ? (security?.step_up_wrong ?? 0) : 0;
    if (wrongSoFar >= MAX_WRONG)
      throw new HttpException(
        'Too many wrong codes. Wait 15 minutes, then try again.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    if (!security?.two_factor_enabled || !security.two_factor_secret)
      throw new StepUpRequired('two_factor_required');
    const clean = code.replace(/\s+/g, '');
    const secret = security.two_factor_secret;
    // Counted for the account with every other code it is asked for (sign-in, settings), before it is checked, so codes sent all at once cannot all slip under the limit; the count kept below on the security row is read and then written, which a burst of requests passes.
    const right = await this.twoFactor.tryCode(
      subject.id,
      () => /^\d{6}$/.test(clean) && this.twoFactor.verifyToken(secret, clean),
    );
    // A right code is spent in the same statement that checks it was not spent, so one code confirms once, on any copy.
    const hash = hashCode(`${subject.id}:${clean}`);
    const spent = right
      ? await this.prisma.userSecurity.updateMany({
          where: {
            user_id: subject.id,
            OR: [
              { step_up_used_code: null },
              { step_up_used_code: { not: hash } },
              { step_up_used_until: { lte: new Date(now) } },
            ],
          },
          data: {
            step_up_used_code: hash,
            step_up_used_until: new Date(now + CODE_MEMORY_MS),
            step_up_wrong: 0,
            step_up_wrong_until: null,
          },
        })
      : { count: 0 };
    if (!right || spent.count === 0) {
      await this.prisma.userSecurity.updateMany({
        where: { user_id: subject.id },
        data: {
          step_up_wrong: wrongSoFar + 1,
          step_up_wrong_until: windowOpen
            ? security.step_up_wrong_until
            : new Date(now + WRONG_WINDOW_MS),
        },
      });
      throw new ForbiddenException(
        right
          ? 'That code was already used. Wait for the next one in your authenticator app.'
          : 'That code is not right. Check your authenticator app and try again.',
      );
    }
    const until = now + CONFIRMATION_MS;
    if (subject.session_id)
      await this.prisma.userSession.updateMany({
        where: { id: subject.session_id, user_id: subject.id },
        data: { step_up_until: new Date(until) },
      });
    else this.sessionless.set(subject.id, until);
    return new Date(until);
  }

  /** Throws StepUpRequired unless this session confirmed within the last five minutes (and the account still has two-factor on). */
  async assertFresh(subject: StepUpSubject): Promise<void> {
    if (!(await this.twoFactorEnabled(subject.id)))
      throw new StepUpRequired('two_factor_required');
    if (!(await this.confirmedUntil(subject)))
      throw new StepUpRequired('confirm_required');
  }

  /** Ends a confirmation early (the panel's Lock button). */
  async forget(subject: StepUpSubject): Promise<void> {
    if (!subject.session_id) {
      this.sessionless.delete(subject.id);
      return;
    }
    await this.prisma.userSession.updateMany({
      where: { id: subject.session_id, user_id: subject.id },
      data: { step_up_until: null },
    });
  }
}
