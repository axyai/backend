import { GUARDS_METADATA } from '@nestjs/common/constants';
import { ConfigService } from '@nestjs/config';
import { StudentsController } from '../students/students.controller';
import { BillingController } from './billing.controller';
import type { BillingService } from './billing.service';
import {
  BILLING_PAUSED_MESSAGE,
  BillingOpenGuard,
  billingOpen,
} from './billing-open';

const config = (value?: string) =>
  ({
    get: (name: string) =>
      name === 'BILLING_PLANS_ACTIVE' ? value : undefined,
  }) as unknown as ConfigService;

describe('pausing paid plans (BILLING_PLANS_ACTIVE)', () => {
  it('opens only on exactly "true", so a missing or mistyped setting keeps checkout shut', () => {
    expect(billingOpen(config('true'))).toBe(true);
    expect(billingOpen(config(' TRUE '))).toBe(true);
    for (const value of [undefined, '', 'false', '1', 'yes', 'on', 'truee'])
      expect(billingOpen(config(value))).toBe(false);
  });

  it('refuses a guarded route with 503 billing_paused and the sentence people see', () => {
    expect(() => new BillingOpenGuard(config()).canActivate()).toThrow(
      expect.objectContaining({
        status: 503,
        response: {
          statusCode: 503,
          code: 'billing_paused',
          message: BILLING_PAUSED_MESSAGE,
        },
      }),
    );
    expect(new BillingOpenGuard(config('true')).canActivate()).toBe(true);
  });

  it('guards every route that buys, manages, or discounts a plan, and nothing that only reads', () => {
    const guarded = (target: object, method: string) =>
      (
        (Reflect.getMetadata(
          GUARDS_METADATA,
          (target as Record<string, unknown>)[method] as object,
        ) as unknown[] | undefined) ?? []
      ).includes(BillingOpenGuard);
    const billing = BillingController.prototype;
    for (const method of [
      'createCheckoutSession',
      'createPortalSession',
      'cancelSubscription',
      'pauseSubscription',
      'resumeSubscription',
    ])
      expect([method, guarded(billing, method)]).toEqual([method, true]);
    for (const method of [
      'getBilling',
      'getInvoices',
      'status',
      'plans',
      'limits',
    ])
      expect([method, guarded(billing, method)]).toEqual([method, false]);
    const students = StudentsController.prototype;
    expect(guarded(students, 'verify')).toBe(true);
    expect(guarded(students, 'confirm')).toBe(true);
    expect(guarded(students, 'me')).toBe(false);
  });

  it('says whether plans can be bought, and lists none while paused', () => {
    const purchasablePlans = jest
      .fn()
      .mockReturnValue([{ plan: 'pro', interval: 'month', price_id: 'p' }]);
    const service = { purchasablePlans } as unknown as BillingService;
    const paused = new BillingController(service, config('false'));
    expect(paused.status()).toEqual({ active: false });
    expect(paused.plans()).toEqual([]);
    expect(purchasablePlans).not.toHaveBeenCalled();
    const open = new BillingController(service, config('true'));
    expect(open.status()).toEqual({ active: true });
    expect(open.plans()).toHaveLength(1);
  });
});
