import { ConfigService } from '@nestjs/config';
import type Stripe from 'stripe';
import { StripeService } from './stripe.service';
import { fakePrisma, ids } from '../common/access/fake-prisma.testing-spec';

/** A Stripe service whose client is a stand-in: nothing here reaches Stripe. `now` is the subscription as Stripe has it at the moment of asking. */
function setup(current: string | null, now: Partial<Stripe.Subscription>) {
  const { prisma, mocks } = fakePrisma();
  mocks.userBilling.findUnique.mockResolvedValue(
    current ? { user_id: ids.owner, stripe_subscription_id: current } : null,
  );
  const service = new StripeService(
    new ConfigService({
      STRIPE_SECRET_KEY: 'sk_test_not_a_real_key',
      STRIPE_WEBHOOK_SECRET: 'whsec_not_a_real_secret',
      STRIPE_PRICE_PRO_MONTHLY: 'price_pro_month',
    }),
    prisma,
  );
  const retrieve = jest.fn().mockResolvedValue(now);
  (service as unknown as { client: unknown }).client = {
    subscriptions: { retrieve },
  };
  return { service, mocks, retrieve };
}

const subscription = (id: string, status: string): Stripe.Subscription =>
  ({
    id,
    status,
    customer: 'cus_1',
    metadata: { userId: ids.owner },
    items: {
      data: [
        {
          price: {
            id: 'price_pro_month',
            unit_amount: 1200,
            currency: 'usd',
            recurring: { interval: 'month' },
          },
        },
      ],
    },
  }) as unknown as Stripe.Subscription;

describe('Stripe events that arrive late or out of order', () => {
  it('does not take a paying person back to Free when the subscription they replaced is deleted after the new one began', async () => {
    const t = setup('sub_new', subscription('sub_old', 'canceled'));
    await t.service.handleSubscriptionCancelled(
      ids.owner,
      subscription('sub_old', 'canceled'),
    );
    expect(t.mocks.user.update).not.toHaveBeenCalled();
    expect(t.mocks.userBilling.update).not.toHaveBeenCalled();
  });

  it('reads the subscription as Stripe has it now, so a stale "active" event after a cancellation does not give the plan back', async () => {
    const t = setup('sub_1', subscription('sub_1', 'canceled'));
    await t.service.updateBillingFromSubscription(
      ids.owner,
      subscription('sub_1', 'active'),
    );
    expect(t.retrieve).toHaveBeenCalledWith('sub_1', expect.anything());
    const data = (
      t.mocks.user.update.mock.calls[0] as [{ data: Record<string, unknown> }]
    )[0].data;
    expect(data.subscription_status).toBe('canceled');
  });

  it('does not let an ended subscription the person replaced overwrite the one in use', async () => {
    const t = setup('sub_new', subscription('sub_old', 'canceled'));
    await t.service.updateBillingFromSubscription(
      ids.owner,
      subscription('sub_old', 'canceled'),
    );
    expect(t.mocks.user.update).not.toHaveBeenCalled();
    expect(t.mocks.userBilling.upsert).not.toHaveBeenCalled();
  });

  it('takes a new subscription that is in use in place of the old one', async () => {
    const t = setup('sub_old', subscription('sub_new', 'active'));
    await t.service.updateBillingFromSubscription(
      ids.owner,
      subscription('sub_new', 'active'),
    );
    expect(t.mocks.user.update).toHaveBeenCalled();
    expect(
      (
        t.mocks.userBilling.upsert.mock.calls[0] as [
          { update: Record<string, unknown> },
        ]
      )[0].update.stripe_subscription_id,
    ).toBe('sub_new');
  });
});
