/**
 * The student price as billing sees it: a verified student whose verification has not lapsed pays through the coupon in STRIPE_STUDENT_COUPON_ID (half off, for ever, set up once in Stripe), which checkout puts on the subscription it creates and the students service takes off when the verification lapses. Kept apart from the students module so billing reads it without importing that module.
 */
import type { PrismaService } from '../prisma/prisma.service';

export const STUDENT_COUPON_SETTING = 'STRIPE_STUDENT_COUPON_ID';

/** A verification lasts a year from the day it is confirmed. */
export const STUDENT_YEAR_MS = 365 * 24 * 60 * 60_000;

/** The student coupon for this person when they are a verified student now and a coupon is set; null otherwise. */
export async function studentCoupon(
  prisma: PrismaService,
  get: (name: string) => string | undefined,
  userId: string,
  now = new Date(),
): Promise<string | null> {
  const coupon = get(STUDENT_COUPON_SETTING)?.trim();
  if (!coupon) return null;
  const row = await prisma.studentVerification.findUnique({
    where: { user_id: userId },
    select: { status: true, expires_at: true },
  });
  return row?.status === 'verified' && row.expires_at && row.expires_at > now
    ? coupon
    : null;
}

/** Notes that the student coupon was put on the person's subscription, so it is taken off when the verification lapses. */
export async function noteStudentDiscount(
  prisma: PrismaService,
  userId: string,
  now = new Date(),
): Promise<void> {
  await prisma.studentVerification.updateMany({
    where: { user_id: userId, status: 'verified' },
    data: { discount_applied_at: now, discount_ended_at: null },
  });
}
