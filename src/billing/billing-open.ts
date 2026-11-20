import {
  CanActivate,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

/** What a person is told while paid plans are paused. */
export const BILLING_PAUSED_MESSAGE =
  'Paid plans are coming soon. Billing is under maintenance, and we are sorry for the wait.';

/** Whether paid plans can be bought and managed: only when BILLING_PLANS_ACTIVE is exactly "true". Anything else, unset included, keeps them paused, so a missing setting never opens checkout by accident. */
export function billingOpen(config: Pick<ConfigService, 'get'>): boolean {
  return (
    (config.get<string>('BILLING_PLANS_ACTIVE') ?? '').trim().toLowerCase() ===
    'true'
  );
}

/** Refuses a route with 503 `code: "billing_paused"` while paid plans are paused: checkout, the Stripe portal, changing a subscription, and student verification (which only exists for a discount at checkout). Reading one's own plan, usage, and invoices stays open, and so does Stripe's webhook, which only ever acts on a signature Stripe made. */
@Injectable()
export class BillingOpenGuard implements CanActivate {
  constructor(private readonly config: ConfigService) {}

  canActivate(): boolean {
    if (billingOpen(this.config)) return true;
    throw new ServiceUnavailableException({
      statusCode: 503,
      code: 'billing_paused',
      message: BILLING_PAUSED_MESSAGE,
    });
  }
}
