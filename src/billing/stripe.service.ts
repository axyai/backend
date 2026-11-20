import { planOfPrice } from '../common/plans';
import {
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Stripe from 'stripe';
import { PrismaService } from '../prisma/prisma.service';

/** The coupon a discount came from. */
function couponOf(discount: Stripe.Discount): string | null {
  const coupon = discount.source?.coupon;
  return typeof coupon === 'string' ? coupon : (coupon?.id ?? null);
}

/** The account's status for a subscription as Stripe has it: Stripe's own status, except that one in use which will end at the close of its period (cancelled from Settings or from Stripe's portal) is cancelling, so a later update event does not turn it back into active. */
export function statusOf(subscription: Stripe.Subscription): string {
  const ending =
    subscription.cancel_at_period_end || Boolean(subscription.cancel_at);
  if (
    ending &&
    (subscription.status === 'active' || subscription.status === 'trialing')
  )
    return 'cancelling';
  return subscription.status;
}

@Injectable()
export class StripeService {
  private client: Stripe | null = null;

  constructor(
    private configService: ConfigService,
    private prisma: PrismaService,
  ) {}

  /** Stripe's client, made on first use: the server starts without Stripe's keys (paid plans can be paused with BILLING_PLANS_ACTIVE until they exist), and only a call that needs Stripe is refused. */
  private get stripe(): Stripe {
    if (this.client) return this.client;
    const key = this.configService.get<string>('STRIPE_SECRET_KEY')?.trim();
    if (!key)
      throw new ServiceUnavailableException(
        'Payments are not set up on this server.',
      );
    this.client = new Stripe(key, { apiVersion: '2025-12-15.clover' });
    return this.client;
  }

  /** The webhook's signing secret, read when an event arrives; without it every event is refused. */
  private get webhookSecret(): string {
    const secret = this.configService
      .get<string>('STRIPE_WEBHOOK_SECRET')
      ?.trim();
    if (!secret)
      throw new ServiceUnavailableException(
        'Payments are not set up on this server.',
      );
    return secret;
  }

  // Construct webhook event
  constructWebhookEvent(rawBody: Buffer, signature: string): Stripe.Event {
    return this.stripe.webhooks.constructEvent(
      rawBody,
      signature,
      this.webhookSecret,
    );
  }

  // Create or get customer
  async getOrCreateCustomer(
    userId: string,
    email: string,
    name?: string,
  ): Promise<string> {
    // Check if customer already exists in our DB
    const billing = await this.prisma.userBilling.findUnique({
      where: { user_id: userId },
    });

    if (billing?.stripe_customer_id) {
      return billing.stripe_customer_id;
    }

    // Create new Stripe customer
    const customer = await this.stripe.customers.create({
      email,
      name,
      metadata: {
        userId,
      },
    });

    // Update our DB
    await this.prisma.userBilling.upsert({
      where: { user_id: userId },
      create: {
        user_id: userId,
        stripe_customer_id: customer.id,
      },
      update: {
        stripe_customer_id: customer.id,
      },
    });

    return customer.id;
  }

  // Create checkout session
  async createCheckoutSession(
    userId: string,
    email: string,
    priceId: string,
    successUrl: string,
    cancelUrl: string,
    /** A verified student's coupon (STRIPE_STUDENT_COUPON_ID), applied to the subscription the checkout creates. */
    coupon?: string,
  ): Promise<Stripe.Checkout.Session> {
    const customerId = await this.getOrCreateCustomer(userId, email);

    return await this.stripe.checkout.sessions.create({
      customer: customerId,
      payment_method_types: ['card'],
      line_items: [
        {
          price: priceId,
          quantity: 1,
        },
      ],
      ...(coupon ? { discounts: [{ coupon }] } : {}),
      mode: 'subscription',
      success_url: successUrl,
      cancel_url: cancelUrl,
      metadata: {
        userId,
      },
      subscription_data: {
        metadata: {
          userId,
        },
      },
    });
  }

  /** Puts the student coupon on the person's current subscription, when there is one and it does not carry it yet; false when there is no subscription to put it on. */
  async applyStudentDiscount(userId: string, coupon: string): Promise<boolean> {
    const billing = await this.prisma.userBilling.findUnique({
      where: { user_id: userId },
      select: { stripe_subscription_id: true },
    });
    if (!billing?.stripe_subscription_id) return false;
    const subscription = await this.stripe.subscriptions.retrieve(
      billing.stripe_subscription_id,
      { expand: ['discounts'] },
    );
    if (['canceled', 'incomplete_expired'].includes(subscription.status))
      return false;
    const discounts = (subscription.discounts ?? []).filter(
      (d): d is Stripe.Discount => typeof d !== 'string',
    );
    if (discounts.some((d) => couponOf(d) === coupon)) return true;
    await this.stripe.subscriptions.update(billing.stripe_subscription_id, {
      discounts: [...discounts.map((d) => ({ discount: d.id })), { coupon }],
    });
    return true;
  }

  /** Takes the student coupon off the person's subscription, leaving any other discount; true when nothing of it is left there (taken off now, never there, or no subscription). */
  async removeStudentDiscount(
    userId: string,
    coupon: string,
  ): Promise<boolean> {
    const billing = await this.prisma.userBilling.findUnique({
      where: { user_id: userId },
      select: { stripe_subscription_id: true },
    });
    if (!billing?.stripe_subscription_id) return true;
    const subscription = await this.stripe.subscriptions.retrieve(
      billing.stripe_subscription_id,
      { expand: ['discounts'] },
    );
    const discounts = (subscription.discounts ?? []).filter(
      (d): d is Stripe.Discount => typeof d !== 'string',
    );
    if (!discounts.some((d) => couponOf(d) === coupon)) return true;
    if (subscription.status === 'canceled') return true;
    const others = discounts.filter((d) => couponOf(d) !== coupon);
    await this.stripe.subscriptions.update(billing.stripe_subscription_id, {
      discounts: others.length ? others.map((d) => ({ discount: d.id })) : '',
    });
    return true;
  }

  // Create billing portal session
  async createPortalSession(
    userId: string,
    returnUrl: string,
  ): Promise<string> {
    const billing = await this.prisma.userBilling.findUnique({
      where: { user_id: userId },
    });

    if (!billing?.stripe_customer_id) {
      throw new NotFoundException(
        'No Stripe customer found. Please subscribe first.',
      );
    }

    const session = await this.stripe.billingPortal.sessions.create({
      customer: billing.stripe_customer_id,
      return_url: returnUrl,
    });

    return session.url;
  }

  // Update billing from checkout session
  async updateBillingFromCheckout(
    userId: string,
    session: Stripe.Checkout.Session,
  ) {
    const subscriptionId = session.subscription as string;
    if (!subscriptionId) {
      return;
    }

    const subscription = await this.stripe.subscriptions.retrieve(
      subscriptionId,
      {
        expand: ['default_payment_method'],
      },
    );

    await this.updateBillingFromSubscription(userId, subscription);
  }

  /** Whether an event about this subscription may change the account: always when the account has none on record or it is the one on record; for another one, only a subscription in use (one that replaces the account's), never one that has ended. Stripe sends events late and out of order, so the subscription a person replaced can be reported after the new one began. */
  private async concernsAccount(
    userId: string,
    subscription: Stripe.Subscription,
    replacing: boolean,
  ): Promise<boolean> {
    const billing = await this.prisma.userBilling.findUnique({
      where: { user_id: userId },
      select: { stripe_subscription_id: true },
    });
    const current = billing?.stripe_subscription_id;
    if (!current || current === subscription.id) return true;
    return replacing && ['active', 'trialing'].includes(subscription.status);
  }

  // Update billing from subscription
  async updateBillingFromSubscription(
    userId: string,
    reported: Stripe.Subscription,
  ) {
    // An event's copy of the subscription may be older than another already applied: the subscription as Stripe has it now decides.
    const subscription = await this.stripe.subscriptions.retrieve(reported.id, {
      expand: ['default_payment_method'],
    });
    if (!(await this.concernsAccount(userId, subscription, true))) return;
    const priceId = subscription.items.data[0]?.price.id;
    const price = subscription.items.data[0]?.price;
    // @ts-expect-error - Stripe SDK types are outdated for API version 2025-10-29.clover
    const currentPeriodEnd = subscription.current_period_end;

    // Map Stripe price to plan name
    const planName = this.getPlanFromPrice(priceId);
    const amount = price?.unit_amount ? price.unit_amount / 100 : 0;
    const billingCycle = price?.recurring?.interval || 'month';
    // When this subscription began, as Stripe dates it, so a replay of an old event cannot move it.
    const subscribedAt = subscription.start_date
      ? new Date(subscription.start_date * 1000)
      : null;

    // Get payment method details
    let paymentMethodLast4: string | null = null;
    let paymentMethodBrand: string | null = null;

    if (subscription.default_payment_method) {
      const paymentMethod =
        typeof subscription.default_payment_method === 'string'
          ? await this.stripe.paymentMethods.retrieve(
              subscription.default_payment_method,
            )
          : subscription.default_payment_method;

      if (paymentMethod.card) {
        paymentMethodLast4 = paymentMethod.card.last4;
        paymentMethodBrand = paymentMethod.card.brand;
      }
    }

    // Update user billing
    await this.prisma.userBilling.upsert({
      where: { user_id: userId },
      create: {
        user_id: userId,
        stripe_customer_id: subscription.customer as string,
        stripe_subscription_id: subscription.id,
        plan_name: planName,
        billing_cycle: billingCycle,
        amount: amount,
        currency: price?.currency || 'usd',
        next_billing_date: currentPeriodEnd
          ? new Date(currentPeriodEnd * 1000)
          : null,
        payment_method_last4: paymentMethodLast4,
        payment_method_brand: paymentMethodBrand,
        subscribed_at: subscribedAt,
      },
      update: {
        stripe_subscription_id: subscription.id,
        plan_name: planName,
        billing_cycle: billingCycle,
        amount: amount,
        currency: price?.currency || 'usd',
        next_billing_date: currentPeriodEnd
          ? new Date(currentPeriodEnd * 1000)
          : null,
        payment_method_last4: paymentMethodLast4,
        payment_method_brand: paymentMethodBrand,
        subscribed_at: subscribedAt,
        updated_at: new Date(),
      },
    });

    await this.prisma.user.update({
      where: { id: userId },
      data: {
        subscription_tier: planName,
        subscription_status: statusOf(subscription),
      },
    });
  }

  // Handle subscription cancellation
  async handleSubscriptionCancelled(
    userId: string,
    subscription: Stripe.Subscription,
  ) {
    if (!(await this.concernsAccount(userId, subscription, false))) return;
    const ended = subscription.ended_at ?? subscription.canceled_at;
    await this.prisma.userBilling.update({
      where: { user_id: userId },
      data: {
        stripe_subscription_id: null,
        plan_name: 'free',
        amount: null,
        next_billing_date: null,
        cancelled_at: ended ? new Date(ended * 1000) : new Date(),
        updated_at: new Date(),
      },
    });

    await this.prisma.user.update({
      where: { id: userId },
      data: {
        subscription_tier: 'free',
        subscription_status: 'cancelled',
      },
    });
  }

  // Handle subscription paused
  async handleSubscriptionPaused(
    userId: string,
    _subscription: Stripe.Subscription,
  ) {
    if (!(await this.concernsAccount(userId, _subscription, false))) return;
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        subscription_status: 'paused',
      },
    });

    await this.prisma.userBilling.update({
      where: { user_id: userId },
      data: {
        updated_at: new Date(),
      },
    });
  }

  // Handle subscription resumed
  async handleSubscriptionResumed(
    userId: string,
    _subscription: Stripe.Subscription,
  ) {
    if (!(await this.concernsAccount(userId, _subscription, false))) return;
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        subscription_status: 'active',
      },
    });

    await this.prisma.userBilling.update({
      where: { user_id: userId },
      data: {
        updated_at: new Date(),
      },
    });
  }

  // Create invoice record
  async createInvoiceRecord(customerId: string, invoice: Stripe.Invoice) {
    // Find user by customer ID
    const billing = await this.prisma.userBilling.findFirst({
      where: { stripe_customer_id: customerId },
    });

    if (!billing) {
      console.error('No billing record found for customer:', customerId);
      return;
    }

    // Check if invoice already exists
    const existingInvoice = await this.prisma.invoice.findFirst({
      where: {
        billing_id: billing.id,
        invoice_number: invoice.number || invoice.id,
      },
    });

    if (existingInvoice) {
      // Update existing invoice
      await this.prisma.invoice.update({
        where: { id: existingInvoice.id },
        data: {
          status: 'paid',
          paid_date: invoice.status_transitions.paid_at
            ? new Date(invoice.status_transitions.paid_at * 1000)
            : new Date(),
          invoice_url: invoice.hosted_invoice_url || invoice.invoice_pdf,
        },
      });
    } else {
      // Create new invoice
      await this.prisma.invoice.create({
        data: {
          billing_id: billing.id,
          invoice_number: invoice.number || invoice.id,
          amount: (invoice.amount_paid || 0) / 100,
          currency: invoice.currency || 'usd',
          status: 'paid',
          invoice_date: new Date(invoice.created * 1000),
          due_date: invoice.due_date ? new Date(invoice.due_date * 1000) : null,
          paid_date: invoice.status_transitions.paid_at
            ? new Date(invoice.status_transitions.paid_at * 1000)
            : new Date(),
          description:
            invoice.description ||
            `Invoice for ${invoice.lines.data[0]?.description || 'subscription'}`,
          invoice_url: invoice.hosted_invoice_url || invoice.invoice_pdf,
        },
      });
    }
  }

  // Handle payment failed
  async handlePaymentFailed(customerId: string, invoice: Stripe.Invoice) {
    const billing = await this.prisma.userBilling.findFirst({
      where: { stripe_customer_id: customerId },
    });

    if (!billing) {
      return;
    }

    // Create or update failed invoice
    const existingInvoice = await this.prisma.invoice.findFirst({
      where: {
        billing_id: billing.id,
        invoice_number: invoice.number || invoice.id,
      },
    });

    if (existingInvoice) {
      await this.prisma.invoice.update({
        where: { id: existingInvoice.id },
        data: {
          status: 'failed',
          invoice_url: invoice.hosted_invoice_url || invoice.invoice_pdf,
        },
      });
    } else {
      await this.prisma.invoice.create({
        data: {
          billing_id: billing.id,
          invoice_number: invoice.number || invoice.id,
          amount: (invoice.amount_due || 0) / 100,
          currency: invoice.currency || 'usd',
          status: 'failed',
          invoice_date: new Date(invoice.created * 1000),
          due_date: invoice.due_date ? new Date(invoice.due_date * 1000) : null,
          description:
            invoice.description ||
            `Invoice for ${invoice.lines.data[0]?.description || 'subscription'}`,
          invoice_url: invoice.hosted_invoice_url || invoice.invoice_pdf,
        },
      });
    }

    // Update user subscription status
    await this.prisma.user.update({
      where: { id: billing.user_id },
      data: {
        subscription_status: 'payment_failed',
      },
    });
  }

  // Handle payment action required (3D Secure, etc.)
  async handlePaymentActionRequired(
    customerId: string,
    _invoice: Stripe.Invoice,
  ) {
    const billing = await this.prisma.userBilling.findFirst({
      where: { stripe_customer_id: customerId },
    });

    if (!billing) {
      return;
    }

    // Update user subscription status
    await this.prisma.user.update({
      where: { id: billing.user_id },
      data: {
        subscription_status: 'payment_action_required',
      },
    });
  }

  // Cancel subscription
  async cancelSubscription(userId: string): Promise<void> {
    const billing = await this.prisma.userBilling.findUnique({
      where: { user_id: userId },
    });

    if (!billing?.stripe_subscription_id) {
      throw new NotFoundException('No active subscription found');
    }

    // Cancel at period end (user keeps access until end of billing period)
    await this.stripe.subscriptions.update(billing.stripe_subscription_id, {
      cancel_at_period_end: true,
    });

    // Update local status
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        subscription_status: 'cancelling',
      },
    });
  }

  // Pause subscription
  async pauseSubscription(userId: string): Promise<void> {
    const billing = await this.prisma.userBilling.findUnique({
      where: { user_id: userId },
    });

    if (!billing?.stripe_subscription_id) {
      throw new NotFoundException('No active subscription found');
    }

    // Pause the subscription
    await this.stripe.subscriptions.update(billing.stripe_subscription_id, {
      pause_collection: {
        behavior: 'mark_uncollectible',
      },
    });

    // Update local status
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        subscription_status: 'paused',
      },
    });
  }

  // Resume subscription
  async resumeSubscription(userId: string): Promise<void> {
    const billing = await this.prisma.userBilling.findUnique({
      where: { user_id: userId },
    });

    if (!billing?.stripe_subscription_id) {
      throw new NotFoundException('No subscription found');
    }

    // Resume the subscription
    await this.stripe.subscriptions.update(billing.stripe_subscription_id, {
      pause_collection: null,
    });

    // Update local status
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        subscription_status: 'active',
      },
    });
  }

  /** The plan a Stripe price buys, from the one plans file. */
  private getPlanFromPrice(priceId: string): string {
    return planOfPrice((name) => this.configService.get<string>(name), priceId);
  }

  // Get subscription status
  async getSubscriptionStatus(userId: string): Promise<any> {
    const billing = await this.prisma.userBilling.findUnique({
      where: { user_id: userId },
    });

    if (!billing?.stripe_subscription_id) {
      return null;
    }

    const subscription = await this.stripe.subscriptions.retrieve(
      billing.stripe_subscription_id,
    );

    // @ts-expect-error - Stripe SDK types are outdated for API version 2025-10-29.clover
    const currentPeriodEnd = subscription.current_period_end;
    const cancelAtPeriodEnd = (subscription as any).cancel_at_period_end;
    const canceledAt = (subscription as any).canceled_at;

    return {
      status: subscription.status,
      currentPeriodEnd: currentPeriodEnd
        ? new Date(currentPeriodEnd * 1000)
        : null,
      cancelAtPeriodEnd: cancelAtPeriodEnd || false,
      canceledAt: canceledAt ? new Date(canceledAt * 1000) : null,
    };
  }
}
