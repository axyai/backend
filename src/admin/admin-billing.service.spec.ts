/**
 * The operators' Billing page: money is summed per currency and never across currencies, a yearly price counts a twelfth a month, a cancelled subscription is counted without a plan, a person past due with an unpaid invoice is one row, a verification past its year is counted as expired, an override names who set it, Stripe is reported as set or not and never by a value, and the routes sit behind the operators' guard.
 */
import { GUARDS_METADATA } from '@nestjs/common/constants';
import type { ConfigService } from '@nestjs/config';
import type { PrismaService } from '../prisma/prisma.service';
import { fakePrisma } from '../common/access/fake-prisma.testing-spec';
import {
  AdminBillingService,
  monthly,
  subscriptionState,
} from './admin-billing.service';
import { AdminInsightsController } from './admin-insights.controller';
import { AdminGuard } from './admin.guard';

const SECRET = 'sk_test_never_shown_anywhere';
const person = (id: string, name: string, plan = 'pro') => ({
  id,
  full_name: name,
  username: name.split(' ').pop()!.toLowerCase(),
  email: `${name.split(' ').pop()!.toLowerCase()}@example.org`,
  avatar_url: null,
  subscription_tier: plan,
});
const euler = person('e', 'Leonhard Euler');
const shannon = person('s', 'Claude Shannon', 'max');
const hilbert = person('h', 'David Hilbert');
const NOW = Date.now();
const anyDate: unknown = expect.any(Date);
const anyPerson = (id: string): unknown => expect.objectContaining({ id });
const day = (n: number) => new Date(NOW - n * 86_400_000);

/** A fake database whose raw queries answer by what they select, so each figure can be traced to its rows. */
function setup(
  raw: { paid?: unknown[]; byDay?: unknown[]; recurring?: unknown[] } = {},
) {
  const { mocks } = fakePrisma();
  const queryRaw = jest.fn((strings: TemplateStringsArray) => {
    const sql = strings.join('?');
    if (sql.includes('month_amount')) return Promise.resolve(raw.paid ?? []);
    if (sql.includes("to_char(date_trunc('day', paid_date"))
      return Promise.resolve(raw.byDay ?? []);
    if (sql.includes('FROM user_billing b'))
      return Promise.resolve(raw.recurring ?? []);
    return Promise.resolve([]);
  });
  const db = new Proxy(
    {},
    {
      get: (_target, key: string) =>
        key === '$queryRaw' ? queryRaw : mocks[key],
    },
  ) as unknown as PrismaService;
  for (const [model, method] of [
    ['user', 'groupBy'],
    ['user', 'findMany'],
    ['invoice', 'findMany'],
    ['invoice', 'groupBy'],
    ['studentVerification', 'groupBy'],
    ['studentVerification', 'findMany'],
    ['planOverride', 'findMany'],
  ])
    mocks[model][method].mockResolvedValue([]);
  mocks.userBilling.count.mockResolvedValue(0);
  mocks.studentVerification.count.mockResolvedValue(0);
  mocks.invoice.count.mockResolvedValue(0);
  const values: Record<string, string> = {
    STRIPE_SECRET_KEY: SECRET,
    STRIPE_WEBHOOK_SECRET: 'whsec_never_shown',
    STRIPE_PRO_MONTHLY_PRICE_ID: 'price_pro_month',
  };
  const config = {
    get: (name: string) => values[name],
  } as unknown as ConfigService;
  return { service: new AdminBillingService(db, config), mocks, queryRaw };
}

describe('subscription states and prices', () => {
  it('groups the statuses Stripe and the server write into the states the page shows', () => {
    expect(subscriptionState('active')).toBe('active');
    expect(subscriptionState('trialing')).toBe('trialing');
    expect(subscriptionState('cancelling')).toBe('cancelling');
    for (const status of [
      'past_due',
      'payment_failed',
      'payment_action_required',
      'unpaid',
    ])
      expect(subscriptionState(status)).toBe('past_due');
    for (const status of ['cancelled', 'canceled', 'incomplete_expired'])
      expect(subscriptionState(status)).toBe('cancelled');
    expect(subscriptionState(null)).toBe('active');
  });

  it('counts a yearly price as a twelfth a month', () => {
    expect(monthly(240, 'year')).toBe(20);
    expect(monthly(24, 'month')).toBe(24);
  });
});

describe('the billing summary', () => {
  it('sums revenue per currency, never across them, and fills every day of the window', async () => {
    const { service } = setup({
      paid: [
        {
          currency: 'usd',
          plan: 'pro',
          amount: '48.00',
          invoices: 2n,
          month_amount: '24.00',
          month_invoices: 1n,
        },
        {
          currency: 'usd',
          plan: 'max',
          amount: '49.00',
          invoices: 1n,
          month_amount: null,
          month_invoices: 0n,
        },
        {
          currency: 'eur',
          plan: 'pro',
          amount: '22.00',
          invoices: 1n,
          month_amount: '22.00',
          month_invoices: 1n,
        },
      ],
      byDay: [
        {
          day: new Date().toISOString().slice(0, 10),
          currency: 'usd',
          amount: '24.00',
        },
      ],
    });
    const { revenue } = await service.summary();
    expect(revenue.totals).toEqual([
      {
        currency: 'usd',
        last_30d: 97,
        invoices_30d: 3,
        this_month: 24,
        invoices_month: 1,
      },
      {
        currency: 'eur',
        last_30d: 22,
        invoices_30d: 1,
        this_month: 22,
        invoices_month: 1,
      },
    ]);
    expect(revenue.by_plan[0]).toEqual({
      plan: 'max',
      currency: 'usd',
      amount: 49,
      invoices: 1,
    });
    expect(revenue.by_day).toHaveLength(30);
    expect(revenue.by_day.at(-1)!.amounts).toEqual({ usd: 24 });
    expect(revenue.by_day[0].amounts).toEqual({});
  });

  it('takes recurring revenue from active subscriptions at list price, yearly ones a twelfth a month', async () => {
    const { service, mocks } = setup({
      recurring: [
        {
          currency: 'usd',
          plan: 'pro',
          cycle: 'month',
          amount: '48.00',
          subscriptions: 2n,
        },
        {
          currency: 'usd',
          plan: 'max',
          cycle: 'year',
          amount: '468.00',
          subscriptions: 1n,
        },
      ],
    });
    mocks.studentVerification.findMany.mockResolvedValue([
      {
        verified_at: day(10),
        expires_at: day(-355),
        discount_applied_at: day(10),
        user: euler,
      },
    ]);
    const { recurring } = await service.summary();
    expect(recurring.totals).toEqual([
      { currency: 'usd', monthly: 87, subscriptions: 3 },
    ]);
    expect(recurring.student_discounted).toBe(1);
  });

  it('counts subscriptions by plan and state, and a cancelled one without a plan', async () => {
    const { service, mocks } = setup();
    mocks.user.groupBy.mockResolvedValue([
      {
        subscription_tier: 'pro',
        subscription_status: 'active',
        _count: { _all: 4 },
      },
      {
        subscription_tier: 'pro',
        subscription_status: 'payment_failed',
        _count: { _all: 1 },
      },
      {
        subscription_tier: 'max',
        subscription_status: 'cancelling',
        _count: { _all: 2 },
      },
      {
        subscription_tier: 'free',
        subscription_status: 'cancelled',
        _count: { _all: 3 },
      },
    ]);
    mocks.userBilling.count.mockResolvedValueOnce(5).mockResolvedValueOnce(2);
    const { subscriptions } = await service.summary();
    expect(subscriptions.counts).toMatchObject({
      active: 4,
      past_due: 1,
      cancelling: 2,
      cancelled: 3,
    });
    expect(subscriptions.by_plan.map((row) => row.plan)).toEqual([
      'pro',
      'max',
    ]);
    expect(subscriptions.by_plan[0]).toMatchObject({ active: 4, past_due: 1 });
    expect(subscriptions.new_30d).toBe(5);
    expect(subscriptions.cancelled_30d).toBe(2);
  });

  it('puts a person past due and their unpaid invoices on one row, longest waiting first', async () => {
    const { service, mocks } = setup();
    mocks.user.findMany.mockResolvedValue([
      {
        ...euler,
        subscription_status: 'past_due',
        billing: {
          amount: 24,
          currency: 'usd',
          billing_cycle: 'month',
          next_billing_date: null,
          updated_at: day(3),
        },
      },
    ]);
    mocks.invoice.findMany.mockResolvedValue([
      {
        invoice_number: 'A-2',
        amount: '49.00',
        currency: 'USD',
        status: 'open',
        invoice_date: day(2),
        billing: { user: shannon },
      },
      {
        invoice_number: 'E-1',
        amount: '24.00',
        currency: 'usd',
        status: 'failed',
        invoice_date: day(20),
        billing: { user: euler },
      },
    ]);
    const { attention } = await service.summary();
    expect(attention).toHaveLength(2);
    expect(attention[0].person.id).toBe(euler.id);
    expect(attention[0]).toMatchObject({
      state: 'past_due',
      invoices: [{ number: 'E-1', amount: 24, status: 'failed' }],
    });
    expect(attention[0].since).toEqual(day(20));
    expect(attention[1]).toMatchObject({
      person: { id: shannon.id },
      state: 'active',
      invoices: [{ currency: 'usd' }],
    });
    // Only unpaid invoices of the last 90 days are read.
    const where = (
      mocks.invoice.findMany.mock.calls[0] as [
        { where: { status: { in: string[] }; invoice_date: { gte: Date } } },
      ]
    )[0].where;
    expect(where.status.in).toEqual(expect.arrayContaining(['failed', 'open']));
    expect(
      Date.now() - where.invoice_date.gte.getTime(),
    ).toBeGreaterThanOrEqual(90 * 86_400_000 - 1000);
  });

  it('counts a verification past its year as expired, not verified', async () => {
    const { service, mocks } = setup();
    mocks.studentVerification.groupBy.mockResolvedValue([
      { status: 'verified', _count: { _all: 3 } },
      { status: 'pending', _count: { _all: 1 } },
    ]);
    mocks.studentVerification.count.mockResolvedValue(1);
    const { students } = await service.summary();
    expect(students.by_status).toEqual([
      { status: 'verified', count: 2 },
      { status: 'pending', count: 1 },
      { status: 'rejected', count: 0 },
      { status: 'expired', count: 1 },
    ]);
  });

  it('lists only overrides in force, by what they change, with who set them', async () => {
    const { service, mocks } = setup();
    mocks.planOverride.findMany.mockResolvedValue([
      {
        limits: { upload_pages: 5000 },
        entitlements: { tools: true },
        note: 'Seminar',
        set_by: 'op',
        expires_at: day(-10),
        updated_at: day(1),
        user: hilbert,
      },
    ]);
    mocks.user.findMany.mockImplementation(
      (args: { where?: { id?: unknown } }) =>
        Promise.resolve(
          args.where?.id
            ? [
                {
                  id: 'op',
                  full_name: 'Sofia Kovalevskaya',
                  email: 'k@example.org',
                },
              ]
            : [],
        ),
    );
    const { overrides } = await service.summary();
    expect(overrides).toEqual([
      expect.objectContaining({
        person: anyPerson('h'),
        limits: ['upload_pages'],
        entitlements: ['tools'],
        set_by: 'Sofia Kovalevskaya',
      }),
    ]);
    const where = (
      mocks.planOverride.findMany.mock.calls[0] as [
        { where: { OR: unknown[] } },
      ]
    )[0].where;
    expect(where.OR).toEqual([
      { expires_at: null },
      { expires_at: { gt: anyDate } },
    ]);
  });

  it('says whether Stripe is set up and what it last sent, never a key', async () => {
    const { service, mocks } = setup();
    mocks.platformSetting.findUnique.mockResolvedValue({
      key: 'stripe_last_event',
      value: {
        type: 'invoice.paid',
        created_at: null,
        received_at: day(0).toISOString(),
        outcome: 'handled',
      },
    });
    const summary = await service.summary();
    expect(summary.stripe).toMatchObject({
      secret_key: true,
      webhook_secret: true,
      prices: 1,
      prices_total: 6,
      student_coupon: false,
      last_event: { type: 'invoice.paid', outcome: 'handled' },
    });
    expect(JSON.stringify(summary)).not.toContain(SECRET);
  });
});

describe('the invoice list', () => {
  it('searches by number or person, filters by a well-formed status, and pages', async () => {
    const { service, mocks } = setup();
    mocks.invoice.findMany.mockResolvedValue([
      {
        id: 'i',
        invoice_number: 'E-1',
        amount: '24.00',
        currency: 'USD',
        status: 'failed',
        invoice_date: day(2),
        paid_date: null,
        billing: { user: euler },
      },
    ]);
    mocks.invoice.count.mockResolvedValue(51);
    mocks.invoice.groupBy.mockResolvedValue([
      { status: 'paid', _count: { _all: 50 } },
      { status: 'failed', _count: { _all: 1 } },
    ]);
    const page = await service.invoices({
      q: 'euler',
      status: 'failed',
      page: 3,
      limit: 25,
    });
    expect(page).toMatchObject({
      total: 51,
      page: 3,
      invoices: [
        { number: 'E-1', amount: 24, currency: 'usd', person: { id: 'e' } },
      ],
    });
    const args = (
      mocks.invoice.findMany.mock.calls[0] as [
        { where: Record<string, unknown>; skip: number; take: number },
      ]
    )[0];
    expect(args.where.status).toBe('failed');
    expect(args.where.OR).toHaveLength(2);
    expect(args.skip).toBe(50);
    await service.invoices({ status: "paid' OR 1=1", page: 1, limit: 25 });
    const unfiltered = (
      mocks.invoice.findMany.mock.calls[1] as [
        { where: Record<string, unknown> },
      ]
    )[0].where;
    expect(unfiltered.status).toBeUndefined();
  });
});

describe('the routes', () => {
  it('sit behind the operators’ guard', () => {
    const guards = Reflect.getMetadata(
      GUARDS_METADATA,
      AdminInsightsController,
    ) as unknown[];
    expect(guards).toContain(AdminGuard);
  });
});
