import {
  Controller,
  Post,
  Req,
  Headers,
  RawBodyRequest,
  BadRequestException,
} from '@nestjs/common';
import { Request } from 'express';
import { StripeService } from './stripe.service';
import Stripe from 'stripe';
import { SkipThrottle } from '@nestjs/throttler';
import { Public } from '../common/decorators/public.decorator';
import { PrismaService } from '../prisma/prisma.service';
import { recordWatch, STRIPE_LAST_EVENT } from '../common/watch-records';

// Stripe calls this without a session and proves itself with its signature instead; it also sends bursts, so the rate limit does not apply.
@Public()
@SkipThrottle()
@Controller('billing/webhook')
export class StripeWebhookController {
  constructor(
    private readonly stripeService: StripeService,
    private readonly prisma: PrismaService,
  ) {}

  @Post()
  async handleWebhook(
    @Req() req: RawBodyRequest<Request>,
    @Headers('stripe-signature') signature: string,
  ) {
    if (!signature) {
      throw new BadRequestException('Missing stripe-signature header');
    }

    if (!req.rawBody) {
      throw new BadRequestException('Missing raw body');
    }

    let event: Stripe.Event;

    try {
      event = this.stripeService.constructWebhookEvent(req.rawBody, signature);
    } catch (err) {
      console.error(`Webhook signature verification failed:`, err.message);
      throw new BadRequestException(`Webhook Error: ${err.message}`);
    }

    // Handle the event, then write down its type, time, and outcome (never its payload) for the operators' Billing page.
    let outcome: 'handled' | 'failed' = 'failed';
    try {
      switch (event.type) {
        case 'checkout.session.completed':
          await this.handleCheckoutSessionCompleted(
            event.data.object as Stripe.Checkout.Session,
          );
          break;

        case 'customer.subscription.created':
        case 'customer.subscription.updated':
          await this.handleSubscriptionUpdated(
            event.data.object as Stripe.Subscription,
          );
          break;

        case 'customer.subscription.deleted':
          await this.handleSubscriptionDeleted(
            event.data.object as Stripe.Subscription,
          );
          break;

        case 'customer.subscription.paused':
          await this.handleSubscriptionPaused(
            event.data.object as Stripe.Subscription,
          );
          break;

        case 'customer.subscription.resumed':
          await this.handleSubscriptionResumed(
            event.data.object as Stripe.Subscription,
          );
          break;

        case 'invoice.paid':
          await this.handleInvoicePaid(event.data.object as Stripe.Invoice);
          break;

        case 'invoice.payment_failed':
          await this.handleInvoicePaymentFailed(
            event.data.object as Stripe.Invoice,
          );
          break;

        case 'invoice.payment_action_required':
          await this.handleInvoicePaymentActionRequired(
            event.data.object as Stripe.Invoice,
          );
          break;

        default:
          console.log(`Unhandled event type: ${event.type}`);
      }

      outcome = 'handled';
      return { received: true };
    } catch (error) {
      console.error(`Error processing webhook event ${event.type}:`, error);
      throw error;
    } finally {
      await recordWatch(this.prisma, STRIPE_LAST_EVENT, {
        type: event.type,
        created_at: event.created
          ? new Date(event.created * 1000).toISOString()
          : null,
        received_at: new Date().toISOString(),
        outcome,
      });
    }
  }

  private async handleCheckoutSessionCompleted(
    session: Stripe.Checkout.Session,
  ) {
    console.log('Checkout session completed:', session.id);

    const userId = session.metadata?.userId;
    if (!userId) {
      console.error('No userId in checkout session metadata');
      return;
    }

    // Update billing info with subscription details
    await this.stripeService.updateBillingFromCheckout(userId, session);
  }

  private async handleSubscriptionUpdated(subscription: Stripe.Subscription) {
    console.log('Subscription updated:', subscription.id);

    const userId = subscription.metadata?.userId;
    if (!userId) {
      console.error('No userId in subscription metadata');
      return;
    }

    await this.stripeService.updateBillingFromSubscription(
      userId,
      subscription,
    );
  }

  private async handleSubscriptionDeleted(subscription: Stripe.Subscription) {
    console.log('Subscription deleted:', subscription.id);

    const userId = subscription.metadata?.userId;
    if (!userId) {
      console.error('No userId in subscription metadata');
      return;
    }

    await this.stripeService.handleSubscriptionCancelled(userId, subscription);
  }

  private async handleSubscriptionPaused(subscription: Stripe.Subscription) {
    console.log('Subscription paused:', subscription.id);

    const userId = subscription.metadata?.userId;
    if (!userId) {
      console.error('No userId in subscription metadata');
      return;
    }

    await this.stripeService.handleSubscriptionPaused(userId, subscription);
  }

  private async handleSubscriptionResumed(subscription: Stripe.Subscription) {
    console.log('Subscription resumed:', subscription.id);

    const userId = subscription.metadata?.userId;
    if (!userId) {
      console.error('No userId in subscription metadata');
      return;
    }

    await this.stripeService.handleSubscriptionResumed(userId, subscription);
  }

  private async handleInvoicePaid(invoice: Stripe.Invoice) {
    console.log('Invoice paid:', invoice.id);

    const customerId = invoice.customer as string;
    if (!customerId) {
      return;
    }

    await this.stripeService.createInvoiceRecord(customerId, invoice);
  }

  private async handleInvoicePaymentFailed(invoice: Stripe.Invoice) {
    console.log('Invoice payment failed:', invoice.id);

    const customerId = invoice.customer as string;
    if (!customerId) {
      return;
    }

    await this.stripeService.handlePaymentFailed(customerId, invoice);
  }

  private async handleInvoicePaymentActionRequired(invoice: Stripe.Invoice) {
    console.log('Invoice payment action required:', invoice.id);

    const customerId = invoice.customer as string;
    if (!customerId) {
      return;
    }

    // Mark as requiring action (e.g., 3D Secure authentication)
    await this.stripeService.handlePaymentActionRequired(customerId, invoice);
  }
}
