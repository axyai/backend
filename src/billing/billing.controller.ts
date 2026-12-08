import { Body, Controller, Get, Post, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BillingOpenGuard, billingOpen } from './billing-open';
import { BillingService } from './billing.service';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { CreateCheckoutDto, CreatePortalDto } from './dto/billing.dto';
import { Public } from '../common/decorators/public.decorator';
import { limitsTable } from '../common/plan-limits';

/** A person's own billing. Nothing here sets a plan, a Stripe id, a payment method, or an invoice: those come only from Stripe's webhook. Cancel, pause, and resume act through Stripe on the caller's own subscription. */
@Controller('billing')
export class BillingController {
  constructor(
    private readonly billingService: BillingService,
    private readonly config: ConfigService,
  ) {}

  /** Whether paid plans can be bought right now (BILLING_PLANS_ACTIVE), public so the site can say so before anyone signs in: `{ active }`. */
  @Public()
  @Get('status')
  status() {
    return { active: billingOpen(this.config) };
  }

  @Get('me')
  async getBilling(@CurrentUser('id') userId: string) {
    return this.billingService.getOrCreateBilling(userId);
  }

  /** What can be bought here: each plan and interval that has a price, so the pricing screens offer only what checkout will accept. Nothing while paid plans are paused. */
  @Get('plans')
  plans() {
    if (!billingOpen(this.config)) return [];
    return this.billingService.purchasablePlans();
  }

  /** What every plan allows, public so the pricing page and its test can read it: `{ plans: [{ plan, name, limits, entitlements }], hard_limits, monthly_measures, resets: "monthly_utc" }`, a null limit meaning unlimited. */
  @Public()
  @Get('limits')
  limits() {
    return limitsTable();
  }

  @Get('invoices')
  async getInvoices(@CurrentUser('id') userId: string) {
    return this.billingService.getInvoices(userId);
  }

  @UseGuards(BillingOpenGuard)
  @Post('subscription/cancel')
  async cancelSubscription(@CurrentUser('id') userId: string) {
    return this.billingService.cancelSubscription(userId);
  }

  @UseGuards(BillingOpenGuard)
  @Post('subscription/pause')
  async pauseSubscription(@CurrentUser('id') userId: string) {
    return this.billingService.pauseSubscription(userId);
  }

  @UseGuards(BillingOpenGuard)
  @Post('subscription/resume')
  async resumeSubscription(@CurrentUser('id') userId: string) {
    return this.billingService.resumeSubscription(userId);
  }

  @UseGuards(BillingOpenGuard)
  @Post('checkout')
  async createCheckoutSession(
    @CurrentUser('id') userId: string,
    @Body() dto: CreateCheckoutDto,
  ) {
    const session = await this.billingService.createCheckoutSession(
      userId,
      dto.priceId,
      dto.successUrl,
      dto.cancelUrl,
    );
    return { url: session.url, sessionId: session.id };
  }

  @UseGuards(BillingOpenGuard)
  @Post('portal')
  async createPortalSession(
    @CurrentUser('id') userId: string,
    @Body() dto: CreatePortalDto,
  ) {
    const url = await this.billingService.createPortalSession(
      userId,
      dto.returnUrl,
    );
    return { url };
  }

  @Get('subscription/status')
  async getSubscriptionStatus(@CurrentUser('id') userId: string) {
    return this.billingService.getSubscriptionStatus(userId);
  }
}
