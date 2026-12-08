import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { StripeService } from './stripe.service';
import { siteUrls } from '../common/site';
import { configuredPrices, type ConfiguredPrice } from '../common/plans';
import {
  noteStudentDiscount,
  studentCoupon,
} from '../students/student-pricing';

/** An address Stripe sends the person back to. It must be on the site's own origin, so a checkout cannot be used to bounce someone to another site; when none is given, `fallbackPath` on the site is used. */
export function siteReturnUrl(
  value: string | undefined,
  fallbackPath: string,
): string {
  const site = new URL(siteUrls().frontend);
  if (!value) return new URL(fallbackPath, site).toString();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new BadRequestException(
      'The return address must be a full address on this site.',
    );
  }
  if (url.origin !== site.origin) {
    throw new BadRequestException('The return address must be on this site.');
  }
  return url.toString();
}

@Injectable()
export class BillingService {
  constructor(
    private prisma: PrismaService,
    private stripeService: StripeService,
    private configService: ConfigService,
  ) {}

  /** What can be bought: every plan and interval with a Stripe price set on this server. */
  purchasablePlans(): ConfiguredPrice[] {
    return configuredPrices((name) => this.configService.get<string>(name));
  }

  configuredPriceIds(): string[] {
    return this.purchasablePlans().map((price) => price.price_id);
  }

  // Get or create user billing info
  async getOrCreateBilling(userId: string) {
    const include = {
      user: {
        select: {
          id: true,
          email: true,
          username: true,
          subscription_tier: true,
          subscription_status: true,
          created_at: true,
        },
      },
    } as const;
    const read = () =>
      this.prisma.userBilling.findUnique({
        where: { user_id: userId },
        include,
      });
    let billing = await read();
    if (!billing) {
      try {
        billing = await this.prisma.userBilling.create({
          data: { user_id: userId },
          include,
        });
      } catch (err) {
        // The billing page reads /billing/me and /billing/invoices at once, so on a first visit both can arrive with no row: the one that loses the unique key reads the row the other made.
        if ((err as { code?: string }).code !== 'P2002') throw err;
        billing = await read();
        if (!billing) throw err;
      }
    }

    return billing;
  }

  // Get user invoices
  async getInvoices(userId: string) {
    const billing = await this.getOrCreateBilling(userId);

    const invoices = await this.prisma.invoice.findMany({
      where: { billing_id: billing.id },
      orderBy: { invoice_date: 'desc' },
    });

    return invoices;
  }

  /** Cancels the caller's own subscription through Stripe, at the end of the paid period. The plan changes when Stripe's webhook reports it, never here. */
  async cancelSubscription(userId: string) {
    const billing = await this.getOrCreateBilling(userId);
    if (!billing.stripe_subscription_id) {
      throw new NotFoundException(
        'You do not have a paid subscription to cancel.',
      );
    }
    await this.stripeService.cancelSubscription(userId);
    return this.getOrCreateBilling(userId);
  }

  // Pause subscription
  async pauseSubscription(userId: string) {
    await this.stripeService.pauseSubscription(userId);
    return await this.getOrCreateBilling(userId);
  }

  // Resume subscription
  async resumeSubscription(userId: string) {
    await this.stripeService.resumeSubscription(userId);
    return await this.getOrCreateBilling(userId);
  }

  // Create Stripe checkout session
  async createCheckoutSession(
    userId: string,
    priceId: string,
    successUrl?: string,
    cancelUrl?: string,
  ) {
    if (!this.configuredPriceIds().includes(priceId)) {
      throw new BadRequestException(
        'That plan is not available. Pick a plan from the billing page.',
      );
    }
    const success = siteReturnUrl(
      successUrl,
      '/settings?section=billing&checkout=success',
    );
    const cancel = siteReturnUrl(
      cancelUrl,
      '/settings?section=billing&checkout=cancelled',
    );

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { email: true, full_name: true },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    // A verified student checks out with the student coupon on the subscription: Stripe shows the half price on its own page and charges it.
    const coupon = await studentCoupon(
      this.prisma,
      (name) => this.configService.get<string>(name),
      userId,
    );
    const session = await this.stripeService.createCheckoutSession(
      userId,
      user.email,
      priceId,
      success,
      cancel,
      coupon ?? undefined,
    );
    if (coupon) await noteStudentDiscount(this.prisma, userId);
    return session;
  }

  // Create Stripe portal session
  async createPortalSession(userId: string, returnUrl?: string) {
    return await this.stripeService.createPortalSession(
      userId,
      siteReturnUrl(returnUrl, '/settings?section=billing'),
    );
  }

  // Get subscription status from Stripe
  async getSubscriptionStatus(userId: string) {
    return await this.stripeService.getSubscriptionStatus(userId);
  }
}
