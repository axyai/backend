/**
 * Student pricing: whether a person is a verified student, and keeping the half price on their subscription only while that holds. A verification is started from Settings, Billing; the verifier (SheerID in production, the development verifier elsewhere) confirms it on its own form, and only the outcome is kept (student_verifications: when, until when, the verifier's id for it), never a document or a school. A verification lasts a year. Two weeks before it lapses the person is told once, and Verify starts a new one that extends it; when it lapses the student coupon is taken off their subscription, which goes on at the regular price from its next charge.
 *
 * In production, a verification starts only when SheerID is set up (SHEERID_PROGRAM_ID, SHEERID_ACCESS_TOKEN, SHEERID_WEBHOOK_SECRET); without it the row in Settings is not shown. The development verifier is never reached there.
 *
 * The hourly sweep is safe with several copies of the backend: each notice and each lapse is claimed with one conditional update, so only one copy tells the person or asks Stripe.
 */
import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationShutdown,
  OnModuleInit,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { StripeService } from '../billing/stripe.service';
import { NotificationsService } from '../notifications/notifications.service';
import { SheerIdVerifier } from './sheerid';
import { TestVerifier } from './test-verifier';
import {
  VerifierError,
  type StudentVerifier,
  type VerifierOutcome,
} from './student-verifier';
import {
  STUDENT_COUPON_SETTING,
  STUDENT_YEAR_MS,
  noteStudentDiscount,
} from './student-pricing';

/** The token a test binds its own verifier to. */
export const STUDENT_VERIFIER = Symbol('student verifier');

const DAY_MS = 24 * 60 * 60_000;
/** How long before a verification lapses the person is told, and may verify again to extend it. */
export const NOTICE_DAYS = 14;
/** A verification started and not finished is offered again after this. */
const PENDING_MS = DAY_MS;
const EVERY_MS = 60 * 60_000;
const FIRST_AFTER_MS = 90_000;

export type StudentStatus = 'none' | 'pending' | 'verified' | 'expired';

export interface StudentState {
  /** Whether a verification can be started on this server. */
  available: boolean;
  status: StudentStatus;
  verified_until: string | null;
  /** Whether Verify would start a new verification now: never verified, lapsed, or within two weeks of lapsing. */
  can_verify: boolean;
  verifier: string | null;
}

export const STUDENT_MESSAGES = {
  unavailable:
    'Student verification is not available right now. Try again later.',
  unconfirmed:
    'That verification was not confirmed. Verify again to try once more.',
  notYours: 'That verification belongs to another account.',
};

/** The day a verification lapses, in words, as notices and the panel write dates. */
function dayInWords(date: Date): string {
  return date.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

@Injectable()
export class StudentsService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(StudentsService.name);
  private timer: NodeJS.Timeout | null = null;
  readonly verifier: StudentVerifier | null;
  now = () => new Date();

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    @Optional() private readonly stripe?: StripeService,
    @Optional() private readonly notifications?: NotificationsService,
    /** A test hands its own verifier. */
    @Optional() @Inject(STUDENT_VERIFIER) verifier?: StudentVerifier,
  ) {
    this.verifier = verifier ?? this.chooseVerifier();
  }

  private get production(): boolean {
    return this.config.get<string>('NODE_ENV') === 'production';
  }

  /** SheerID when it is set up; otherwise the development verifier outside production, and nothing in production. */
  private chooseVerifier(): StudentVerifier | null {
    const programId = this.config.get<string>('SHEERID_PROGRAM_ID')?.trim();
    const accessToken = this.config.get<string>('SHEERID_ACCESS_TOKEN')?.trim();
    const webhookSecret = this.config
      .get<string>('SHEERID_WEBHOOK_SECRET')
      ?.trim();
    if (programId && accessToken && webhookSecret)
      return new SheerIdVerifier({ programId, accessToken, webhookSecret });
    if (this.production) return null;
    return new TestVerifier(false);
  }

  private get coupon(): string | null {
    return this.config.get<string>(STUDENT_COUPON_SETTING)?.trim() || null;
  }

  onModuleInit() {
    if (process.env.NODE_ENV === 'test') return;
    setTimeout(() => void this.sweep(), FIRST_AFTER_MS).unref();
    this.timer = setInterval(() => void this.sweep(), EVERY_MS);
    this.timer.unref();
  }

  onApplicationShutdown() {
    if (this.timer) clearInterval(this.timer);
  }

  /** `GET /students/me`. */
  async state(userId: string): Promise<StudentState> {
    const row = await this.prisma.studentVerification.findUnique({
      where: { user_id: userId },
    });
    const now = this.now();
    let status: StudentStatus = 'none';
    if (row?.status === 'verified' && row.expires_at && row.expires_at > now)
      status = 'verified';
    else if (row?.status === 'verified' || row?.status === 'expired')
      status = 'expired';
    else if (
      row?.status === 'pending' &&
      now.getTime() - row.started_at.getTime() < PENDING_MS
    )
      status = 'pending';
    const lapsing =
      status === 'verified' &&
      row!.expires_at!.getTime() - now.getTime() <= NOTICE_DAYS * DAY_MS;
    return {
      available: this.verifier !== null,
      status,
      verified_until:
        status === 'verified' || status === 'expired'
          ? (row?.expires_at?.toISOString() ?? null)
          : null,
      can_verify: this.verifier !== null && (status !== 'verified' || lapsing),
      verifier: row?.provider ?? null,
    };
  }

  /** `POST /students/verify`: starts a verification and answers the verifier's form address (`url`), or, for a verifier that decides at once, the new state with `url: null`. A verified student more than two weeks from lapsing is answered with the state as it is. */
  async start(userId: string): Promise<StudentState & { url: string | null }> {
    const verifier = this.verifier;
    if (!verifier)
      throw new ServiceUnavailableException(STUDENT_MESSAGES.unavailable);
    const before = await this.state(userId);
    if (!before.can_verify) return { ...before, url: null };
    const now = this.now();
    // A verified student who verifies again keeps the current year until the new one is confirmed, so only the reference and the start move.
    const row = await this.prisma.studentVerification.upsert({
      where: { user_id: userId },
      create: { user_id: userId, provider: verifier.name, started_at: now },
      update:
        before.status === 'verified'
          ? { provider: verifier.name, started_at: now }
          : {
              provider: verifier.name,
              status: 'pending',
              provider_ref: null,
              started_at: now,
            },
    });
    let started: Awaited<ReturnType<StudentVerifier['start']>>;
    try {
      started = await verifier.start(row.id);
    } catch {
      throw new ServiceUnavailableException(STUDENT_MESSAGES.unavailable);
    }
    if (started.outcome) {
      await this.settle(started.outcome, verifier.name);
      return { ...(await this.state(userId)), url: null };
    }
    return { ...(await this.state(userId)), url: started.url };
  }

  /** `POST /students/confirm`: the verifier's own id, from the address its form sends the person back to. The outcome is read from the verifier, and must be this person's. */
  async confirm(userId: string, providerRef: string): Promise<StudentState> {
    const verifier = this.verifier;
    if (!verifier)
      throw new ServiceUnavailableException(STUDENT_MESSAGES.unavailable);
    const outcome = await this.lookup(verifier, providerRef);
    const row = outcome.reference
      ? await this.prisma.studentVerification.findUnique({
          where: { id: outcome.reference },
          select: { user_id: true },
        })
      : null;
    if (!row) throw new NotFoundException(STUDENT_MESSAGES.unconfirmed);
    if (row.user_id !== userId)
      throw new BadRequestException(STUDENT_MESSAGES.notYours);
    if (!outcome.verified)
      throw new BadRequestException(STUDENT_MESSAGES.unconfirmed);
    await this.settle(outcome, verifier.name);
    return this.state(userId);
  }

  /** `POST /students/webhook/sheerid`: the verifier says a verification moved. Unsigned bodies are refused; the outcome is read from the verifier, never from the body. Answers whether it was recorded. */
  async webhook(
    rawBody: Buffer | undefined,
    signature: string | undefined,
  ): Promise<{ received: true; recorded: boolean }> {
    const verifier = this.verifier;
    if (!verifier || !rawBody || !verifier.signed(rawBody, signature))
      throw new BadRequestException('The request is not signed.');
    let body: { verificationId?: unknown };
    try {
      body = JSON.parse(rawBody.toString('utf8')) as typeof body;
    } catch {
      throw new BadRequestException('The body is not JSON.');
    }
    if (typeof body.verificationId !== 'string')
      return { received: true, recorded: false };
    const outcome = await this.lookup(verifier, body.verificationId);
    return {
      received: true,
      recorded: await this.settle(outcome, verifier.name),
    };
  }

  private async lookup(
    verifier: StudentVerifier,
    providerRef: string,
  ): Promise<VerifierOutcome> {
    try {
      return await verifier.lookup(providerRef);
    } catch (error) {
      if (error instanceof VerifierError && error.reason === 'unknown')
        throw new NotFoundException(STUDENT_MESSAGES.unconfirmed);
      this.logger.warn(
        `The student verifier did not answer: ${(error as Error)?.message ?? 'error'}`,
      );
      throw new ServiceUnavailableException(STUDENT_MESSAGES.unavailable);
    }
  }

  /** Records a confirmed verification on the row its reference names: verified for a year from now, the notice and the lapse reset, and the student coupon put on a subscription the person already has. The same verification told twice (the webhook and the return address) is recorded once. False when nothing was recorded. */
  private async settle(
    outcome: VerifierOutcome,
    provider: string,
  ): Promise<boolean> {
    if (!outcome.verified || !outcome.reference) return false;
    const now = this.now();
    const { count } = await this.prisma.studentVerification.updateMany({
      where: {
        id: outcome.reference,
        NOT: { provider_ref: outcome.providerRef, status: 'verified' },
      },
      data: {
        status: 'verified',
        provider,
        provider_ref: outcome.providerRef,
        verified_at: now,
        expires_at: new Date(now.getTime() + STUDENT_YEAR_MS),
        notice_sent_at: null,
      },
    });
    if (count === 0) return false;
    const row = await this.prisma.studentVerification.findUnique({
      where: { id: outcome.reference },
      select: { user_id: true },
    });
    if (row) await this.applyDiscount(row.user_id);
    return true;
  }

  /** Puts the student coupon on the person's current subscription, when both exist; a failure is logged and the next checkout or the panel shows it. */
  private async applyDiscount(userId: string): Promise<void> {
    const coupon = this.coupon;
    if (!coupon || !this.stripe) return;
    try {
      if (await this.stripe.applyStudentDiscount(userId, coupon))
        await noteStudentDiscount(this.prisma, userId, this.now());
    } catch (error) {
      this.logger.warn(
        `The student coupon was not put on a subscription: ${(error as Error)?.name ?? 'error'}`,
      );
    }
  }

  /** The hourly run: tells each student whose verification lapses within two weeks, once; marks lapsed verifications; and takes the student coupon off their subscriptions (again on a later run when Stripe could not be asked). Answers how many of each. */
  async sweep(): Promise<{ noticed: number; lapsed: number; removed: number }> {
    const done = { noticed: 0, lapsed: 0, removed: 0 };
    try {
      const now = this.now();
      const soon = await this.prisma.studentVerification.findMany({
        where: {
          status: 'verified',
          notice_sent_at: null,
          expires_at: {
            gt: now,
            lte: new Date(now.getTime() + NOTICE_DAYS * DAY_MS),
          },
        },
        select: { id: true, user_id: true, expires_at: true },
        take: 200,
      });
      for (const row of soon) {
        const { count } = await this.prisma.studentVerification.updateMany({
          where: { id: row.id, notice_sent_at: null, status: 'verified' },
          data: { notice_sent_at: now },
        });
        if (count === 0 || !row.expires_at) continue;
        done.noticed += 1;
        await this.notifications
          ?.raise({
            userId: row.user_id,
            kind: 'plan.student_ending',
            subject: 'plan:student',
            title: `Your student price ends on ${dayInWords(row.expires_at)}`,
            excerpt: 'Verify again in Settings, Billing to keep half price.',
            link: '/settings?section=billing',
            dedupeKey: `plan:student:${row.expires_at.toISOString().slice(0, 10)}`,
          })
          .catch(() => undefined);
      }
      const lapsed = await this.prisma.studentVerification.findMany({
        where: { status: 'verified', expires_at: { lte: now } },
        select: { id: true },
        take: 200,
      });
      for (const row of lapsed) {
        const { count } = await this.prisma.studentVerification.updateMany({
          where: { id: row.id, status: 'verified', expires_at: { lte: now } },
          data: { status: 'expired' },
        });
        done.lapsed += count;
      }
      const coupon = this.coupon;
      if (coupon && this.stripe) {
        const discounted = await this.prisma.studentVerification.findMany({
          where: {
            status: 'expired',
            discount_applied_at: { not: null },
            discount_ended_at: null,
          },
          select: { id: true, user_id: true },
          take: 200,
        });
        for (const row of discounted) {
          try {
            if (!(await this.stripe.removeStudentDiscount(row.user_id, coupon)))
              continue;
            await this.prisma.studentVerification.updateMany({
              where: { id: row.id, status: 'expired' },
              data: { discount_ended_at: now },
            });
            done.removed += 1;
          } catch (error) {
            this.logger.warn(
              `The student coupon was not taken off a subscription: ${(error as Error)?.name ?? 'error'}`,
            );
          }
        }
      }
    } catch (error) {
      this.logger.warn(
        `The student pricing sweep stopped: ${(error as Error)?.name ?? 'error'}`,
      );
    }
    return done;
  }
}
