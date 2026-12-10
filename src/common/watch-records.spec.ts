/**
 * What the server writes down for the operators' panel: the last Stripe event's type, time, and outcome (never its payload), the last trash purge run (only by the copy that did the work), and the subscription facts Billing counts (a subscription that will end is cancelling, when one began, and when one ended).
 */
import { ConfigService } from '@nestjs/config';
import type Stripe from 'stripe';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { StripeService, statusOf } from '../billing/stripe.service';
import { StripeWebhookController } from '../billing/stripe-webhook.controller';
import { TrashPurgeService } from '../trash/trash-purge.service';
import { fakePrisma, ids } from './access/fake-prisma.testing-spec';
import {
  readWatch,
  recordWatch,
  STRIPE_LAST_EVENT,
  TRASH_LAST_PURGE,
} from './watch-records';

const anyString: unknown = expect.any(String);
type Upsert = {
  where: { key: string };
  create: { value: Record<string, unknown> };
};
const upserted = (mock: jest.Mock) =>
  (mock.mock.calls as [Upsert][]).map(([args]) => args);

describe('watch records', () => {
  it('never fail the work they describe, and read back as written', async () => {
    const { prisma, mocks } = fakePrisma();
    mocks.platformSetting.upsert.mockRejectedValue(new Error('database gone'));
    await expect(
      recordWatch(prisma, TRASH_LAST_PURGE, {
        at: 'now',
        deleted: {},
        messages: 0,
        uploads: 0,
        removed: 0,
        kept: 0,
        queued: 0,
      }),
    ).resolves.toBeUndefined();
    mocks.platformSetting.findUnique.mockResolvedValue({
      key: 'x',
      value: { type: 'invoice.paid' },
    });
    expect(await readWatch(prisma, STRIPE_LAST_EVENT)).toEqual({
      type: 'invoice.paid',
    });
    mocks.platformSetting.findUnique.mockResolvedValue(null);
    expect(await readWatch(prisma, STRIPE_LAST_EVENT)).toBeNull();
  });
});

describe('the Stripe webhook', () => {
  function webhook(handle: () => Promise<void>) {
    const { prisma, mocks } = fakePrisma();
    const event = {
      id: 'evt_1',
      type: 'invoice.paid',
      created: 1_760_000_000,
      data: {
        object: {
          id: 'in_1',
          customer: 'cus_1',
          customer_email: 'gauss@example.org',
        },
      },
    } as unknown as Stripe.Event;
    const stripe = {
      constructWebhookEvent: () => event,
      createInvoiceRecord: jest.fn(handle),
    } as unknown as StripeService;
    const controller = new StripeWebhookController(stripe, prisma);
    const request = { rawBody: Buffer.from('{}') } as RawBodyRequest<Request>;
    return { controller, mocks, request };
  }

  it('writes down the type, time, and outcome of the last event, and nothing of what it carried', async () => {
    const { controller, mocks, request } = webhook(() => Promise.resolve());
    await controller.handleWebhook(request, 'sig');
    const [write] = upserted(mocks.platformSetting.upsert);
    expect(write.where.key).toBe(STRIPE_LAST_EVENT);
    expect(write.create.value).toEqual({
      type: 'invoice.paid',
      created_at: new Date(1_760_000_000_000).toISOString(),
      received_at: anyString,
      outcome: 'handled',
    });
    expect(JSON.stringify(write)).not.toContain('gauss@example.org');
    expect(JSON.stringify(write)).not.toContain('cus_1');
  });

  it('writes down an event the server failed to handle, and still answers Stripe with the failure', async () => {
    const { controller, mocks, request } = webhook(() =>
      Promise.reject(new Error('database gone')),
    );
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(controller.handleWebhook(request, 'sig')).rejects.toThrow(
      'database gone',
    );
    expect(upserted(mocks.platformSetting.upsert)[0].create.value.outcome).toBe(
      'failed',
    );
  });
});

describe('the trash purge', () => {
  function purge(locked: boolean) {
    const { prisma, mocks } = fakePrisma();
    const tx = { $queryRaw: () => Promise.resolve([{ locked }]) };
    const db = new Proxy(prisma, {
      get: (target, key) =>
        key === '$transaction'
          ? (work: (t: unknown) => Promise<unknown>) => work(tx)
          : (target as unknown as Record<string | symbol, unknown>)[key],
    });
    const trash = {
      stampUnstamped: jest.fn().mockResolvedValue(0),
      due: jest.fn().mockResolvedValue({
        projects: [],
        chats: [{ id: 'c' }],
        panels: [],
        papers: [],
        recordings: [],
      }),
      erase: jest.fn().mockResolvedValue({ removed: 2, kept: 1, queued: 0 }),
    };
    const cleanup = {
      retryDue: jest.fn().mockResolvedValue({ removed: 1, kept: 0, queued: 1 }),
      sweepIssuedUploads: jest
        .fn()
        .mockResolvedValue({ removed: 0, kept: 0, queued: 0, looked: 4 }),
    };
    return {
      service: new TrashPurgeService(db, trash as never, cleanup as never),
      mocks,
    };
  }

  it('records what a run removed, objects from its retries included', async () => {
    const { service, mocks } = purge(true);
    await service.runOnce();
    const [write] = upserted(mocks.platformSetting.upsert);
    expect(write.where.key).toBe(TRASH_LAST_PURGE);
    expect(write.create.value).toMatchObject({
      deleted: { chat: 1, project: 0 },
      uploads: 4,
      removed: 3,
      kept: 1,
      queued: 1,
    });
  });

  it('records nothing when another copy held the lock', async () => {
    const { service, mocks } = purge(false);
    await service.runOnce();
    expect(mocks.platformSetting.upsert).not.toHaveBeenCalled();
  });
});

describe('subscriptions as Billing counts them', () => {
  const subscription = (fields: Partial<Stripe.Subscription>) =>
    ({
      id: 'sub_1',
      status: 'active',
      customer: 'cus_1',
      cancel_at_period_end: false,
      cancel_at: null,
      start_date: 1_750_000_000,
      ended_at: null,
      canceled_at: null,
      metadata: { userId: ids.owner },
      items: {
        data: [
          {
            price: {
              id: 'price_pro_month',
              unit_amount: 2400,
              currency: 'usd',
              recurring: { interval: 'month' },
            },
          },
        ],
      },
      ...fields,
    }) as unknown as Stripe.Subscription;

  function stripe(now: Stripe.Subscription) {
    const { prisma, mocks } = fakePrisma();
    mocks.userBilling.findUnique.mockResolvedValue({
      user_id: ids.owner,
      stripe_subscription_id: 'sub_1',
    });
    const service = new StripeService(
      new ConfigService({
        STRIPE_SECRET_KEY: 'sk_test_not_real',
        STRIPE_WEBHOOK_SECRET: 'whsec_not_real',
        STRIPE_PRICE_PRO_MONTHLY: 'price_pro_month',
      }),
      prisma,
    );
    (service as unknown as { client: unknown }).client = {
      subscriptions: { retrieve: jest.fn().mockResolvedValue(now) },
    };
    return { service, mocks };
  }

  it('calls a subscription in use that will end at its period’s close cancelling, however it was cancelled', () => {
    expect(statusOf(subscription({ cancel_at_period_end: true }))).toBe(
      'cancelling',
    );
    expect(statusOf(subscription({ cancel_at: 1_790_000_000 }))).toBe(
      'cancelling',
    );
    expect(
      statusOf(
        subscription({ status: 'trialing', cancel_at_period_end: true }),
      ),
    ).toBe('cancelling');
    expect(
      statusOf(
        subscription({ status: 'past_due', cancel_at_period_end: true }),
      ),
    ).toBe('past_due');
    expect(statusOf(subscription({}))).toBe('active');
  });

  it('keeps cancelling when Stripe reports the cancelled subscription again, and dates its start from Stripe', async () => {
    const now = subscription({ cancel_at_period_end: true });
    const { service, mocks } = stripe(now);
    await service.updateBillingFromSubscription(ids.owner, now);
    const user = (
      mocks.user.update.mock.calls[0] as [{ data: Record<string, unknown> }]
    )[0].data;
    expect(user.subscription_status).toBe('cancelling');
    const billing = (
      mocks.userBilling.upsert.mock.calls[0] as [
        { update: Record<string, unknown> },
      ]
    )[0].update;
    expect(billing.subscribed_at).toEqual(new Date(1_750_000_000_000));
  });

  it('dates the end of a subscription from when Stripe ended it', async () => {
    const ended = subscription({ status: 'canceled', ended_at: 1_760_000_000 });
    const { service, mocks } = stripe(ended);
    await service.handleSubscriptionCancelled(ids.owner, ended);
    const billing = (
      mocks.userBilling.update.mock.calls[0] as [
        { data: Record<string, unknown> },
      ]
    )[0].data;
    expect(billing.cancelled_at).toEqual(new Date(1_760_000_000_000));
  });
});
