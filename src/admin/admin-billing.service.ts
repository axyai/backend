import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '../../generated/prisma/client';
import { configuredPrices } from '../common/plans';
import {
  readWatch,
  STRIPE_LAST_EVENT,
  type StripeEventRecord,
} from '../common/watch-records';
import { PrismaService } from '../prisma/prisma.service';
import {
  cents,
  DAY,
  daysOf,
  monthStart,
  num,
  personFields,
  personOf,
  windowStart,
} from './admin-time';

/**
 * What the operators' Billing page reads, from what Axya stores and nothing else: invoices and subscriptions as Stripe's webhook wrote them (billing/stripe.service.ts), student verifications, and plan overrides. Nothing here asks Stripe. Amounts stay in each invoice's own currency and are never converted or added across currencies.
 */

/** A subscription's state as the page groups it, from the status stored on the account (Stripe's own word, or one the server set). */
export type SubscriptionState =
  'active' | 'trialing' | 'cancelling' | 'past_due' | 'paused' | 'cancelled';

const PAST_DUE = [
  'past_due',
  'payment_failed',
  'payment_action_required',
  'unpaid',
  'incomplete',
];
const CANCELLED = ['cancelled', 'canceled', 'incomplete_expired'];
/** Invoice states that mean money was asked for and has not come. */
export const UNPAID = ['failed', 'open', 'uncollectible', 'payment_failed'];

export function subscriptionState(status: string | null): SubscriptionState {
  const value = (status ?? 'active').trim().toLowerCase();
  if (PAST_DUE.includes(value)) return 'past_due';
  if (CANCELLED.includes(value)) return 'cancelled';
  if (value === 'trialing' || value === 'cancelling' || value === 'paused')
    return value;
  return 'active';
}

/** Monthly amount of a price billed every `cycle`. */
export function monthly(amount: number, cycle: string | null): number {
  return cycle === 'year' || cycle === 'yearly' ? amount / 12 : amount;
}

const STATE_ORDER: SubscriptionState[] = [
  'active',
  'trialing',
  'cancelling',
  'past_due',
  'paused',
  'cancelled',
];

const INVOICE_STATUSES = /^[a-z_]{1,32}$/;

@Injectable()
export class AdminBillingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  /** Revenue, subscriptions, payments that need attention, students, overrides in force, and whether Stripe is set up and talking to the server. */
  async summary() {
    const now = Date.now();
    const since30 = windowStart(30, now);
    const month = monthStart(now);
    const since90 = new Date(now - 90 * DAY);

    const [
      paid,
      byDay,
      recurring,
      tiers,
      started,
      ended,
      unpaid,
      pastDue,
      students,
      discounted,
      overrides,
      lastEvent,
    ] = await Promise.all([
      // Paid in the window and this month, by currency and by the plan the account is on now (an invoice does not record its plan).
      this.prisma.$queryRaw<
        {
          currency: string;
          plan: string;
          amount: unknown;
          invoices: bigint;
          month_amount: unknown;
          month_invoices: bigint;
        }[]
      >`SELECT lower(i.currency) AS currency, u.subscription_tier AS plan, sum(i.amount) FILTER (WHERE i.paid_date >= ${since30}) AS amount, count(*) FILTER (WHERE i.paid_date >= ${since30}) AS invoices, sum(i.amount) FILTER (WHERE i.paid_date >= ${month}) AS month_amount, count(*) FILTER (WHERE i.paid_date >= ${month}) AS month_invoices FROM invoices i JOIN user_billing b ON b.id = i.billing_id JOIN users u ON u.id = b.user_id WHERE i.status = 'paid' AND i.paid_date >= ${since30 < month ? since30 : month} GROUP BY 1, 2`,
      this.prisma.$queryRaw<
        { day: string; currency: string; amount: unknown }[]
      >`SELECT to_char(date_trunc('day', paid_date AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS day, lower(currency) AS currency, sum(amount) AS amount FROM invoices WHERE status = 'paid' AND paid_date >= ${since30} GROUP BY 1, 2`,
      // The price on each subscription that is active and will renew, at list price: the student coupon lives in Stripe, so its discount is not in these rows.
      this.prisma.$queryRaw<
        {
          currency: string;
          plan: string;
          cycle: string | null;
          amount: unknown;
          subscriptions: bigint;
        }[]
      >`SELECT lower(coalesce(b.currency, 'usd')) AS currency, u.subscription_tier AS plan, b.billing_cycle AS cycle, sum(b.amount) AS amount, count(*) AS subscriptions FROM user_billing b JOIN users u ON u.id = b.user_id WHERE b.stripe_subscription_id IS NOT NULL AND b.amount IS NOT NULL AND u.subscription_tier <> 'free' AND u.subscription_status = 'active' GROUP BY 1, 2, 3`,
      this.prisma.user.groupBy({
        by: ['subscription_tier', 'subscription_status'],
        where: {
          NOT: { subscription_tier: 'free', subscription_status: 'active' },
        },
        _count: { _all: true },
      }),
      this.prisma.userBilling.count({
        where: { subscribed_at: { gte: since30 } },
      }),
      this.prisma.userBilling.count({
        where: { cancelled_at: { gte: since30 } },
      }),
      this.prisma.invoice.findMany({
        where: { status: { in: UNPAID }, invoice_date: { gte: since90 } },
        select: {
          invoice_number: true,
          amount: true,
          currency: true,
          status: true,
          invoice_date: true,
          billing: { select: { user: { select: personFields } } },
        },
        orderBy: { invoice_date: 'desc' },
        take: 200,
      }),
      this.prisma.user.findMany({
        where: { subscription_status: { in: PAST_DUE } },
        select: {
          ...personFields,
          subscription_status: true,
          billing: {
            select: {
              amount: true,
              currency: true,
              billing_cycle: true,
              next_billing_date: true,
              updated_at: true,
            },
          },
        },
        take: 200,
      }),
      this.prisma.studentVerification.groupBy({
        by: ['status'],
        _count: { _all: true },
      }),
      this.prisma.studentVerification.findMany({
        where: {
          status: 'verified',
          discount_applied_at: { not: null },
          discount_ended_at: null,
        },
        select: {
          verified_at: true,
          expires_at: true,
          discount_applied_at: true,
          user: { select: personFields },
        },
        orderBy: { expires_at: 'asc' },
        take: 200,
      }),
      this.prisma.planOverride.findMany({
        where: {
          OR: [{ expires_at: null }, { expires_at: { gt: new Date(now) } }],
        },
        select: {
          limits: true,
          entitlements: true,
          note: true,
          set_by: true,
          expires_at: true,
          updated_at: true,
          user: { select: personFields },
        },
        orderBy: { updated_at: 'desc' },
      }),
      readWatch<StripeEventRecord>(this.prisma, STRIPE_LAST_EVENT),
    ]);

    const expiredStudents = await this.prisma.studentVerification.count({
      where: { status: 'verified', expires_at: { lte: new Date(now) } },
    });

    return {
      generated_at: new Date(now).toISOString(),
      stripe: this.stripe(lastEvent),
      revenue: this.revenue(paid, byDay, now),
      recurring: this.recurring(recurring, discounted.length),
      subscriptions: {
        ...this.subscriptions(tiers),
        new_30d: started,
        cancelled_30d: ended,
      },
      attention: this.attention(unpaid, pastDue),
      students: {
        // A verification past its year reads verified until the students job (students.service.ts) marks it; it is counted as expired here.
        by_status: this.studentStates(students, expiredStudents),
        discounted: discounted.map((row) => ({
          person: personOf(row.user),
          verified_at: row.verified_at,
          expires_at: row.expires_at,
          discount_applied_at: row.discount_applied_at,
        })),
      },
      overrides: await this.overrides(overrides),
    };
  }

  private stripe(lastEvent: StripeEventRecord | null) {
    const read = (name: string) => this.config.get<string>(name)?.trim() || '';
    return {
      secret_key: !!read('STRIPE_SECRET_KEY'),
      webhook_secret: !!read('STRIPE_WEBHOOK_SECRET'),
      prices: configuredPrices(read).length,
      prices_total: 6,
      student_coupon: !!read('STRIPE_STUDENT_COUPON_ID'),
      last_event: lastEvent,
    };
  }

  private revenue(
    rows: {
      currency: string;
      plan: string;
      amount: unknown;
      invoices: bigint;
      month_amount: unknown;
      month_invoices: bigint;
    }[],
    byDay: { day: string; currency: string; amount: unknown }[],
    now: number,
  ) {
    const currencies = new Map<
      string,
      {
        currency: string;
        last_30d: number;
        invoices_30d: number;
        this_month: number;
        invoices_month: number;
      }
    >();
    for (const row of rows) {
      const entry = currencies.get(row.currency) ?? {
        currency: row.currency,
        last_30d: 0,
        invoices_30d: 0,
        this_month: 0,
        invoices_month: 0,
      };
      entry.last_30d = cents(entry.last_30d + num(row.amount));
      entry.invoices_30d += num(row.invoices);
      entry.this_month = cents(entry.this_month + num(row.month_amount));
      entry.invoices_month += num(row.month_invoices);
      currencies.set(row.currency, entry);
    }
    const totals = [...currencies.values()].sort(
      (a, b) => b.last_30d - a.last_30d,
    );
    return {
      month_start: monthStart(now).toISOString(),
      totals,
      by_plan: rows
        .filter((row) => num(row.invoices) > 0)
        .map((row) => ({
          plan: row.plan,
          currency: row.currency,
          amount: cents(row.amount),
          invoices: num(row.invoices),
        }))
        .sort((a, b) => b.amount - a.amount),
      by_day: daysOf(30, now).map((day) => ({
        day,
        amounts: Object.fromEntries(
          byDay
            .filter((row) => row.day === day)
            .map((row) => [row.currency, cents(row.amount)]),
        ),
      })),
    };
  }

  private recurring(
    rows: {
      currency: string;
      plan: string;
      cycle: string | null;
      amount: unknown;
      subscriptions: bigint;
    }[],
    discounted: number,
  ) {
    const totals = new Map<
      string,
      { currency: string; monthly: number; subscriptions: number }
    >();
    for (const row of rows) {
      const entry = totals.get(row.currency) ?? {
        currency: row.currency,
        monthly: 0,
        subscriptions: 0,
      };
      entry.monthly = cents(
        entry.monthly + monthly(num(row.amount), row.cycle),
      );
      entry.subscriptions += num(row.subscriptions);
      totals.set(row.currency, entry);
    }
    return {
      totals: [...totals.values()].sort((a, b) => b.monthly - a.monthly),
      // Subscriptions carrying the student coupon now: their real price is lower than the list price counted above.
      student_discounted: discounted,
    };
  }

  private subscriptions(
    rows: {
      subscription_tier: string;
      subscription_status: string;
      _count: { _all: number };
    }[],
  ) {
    const counts = Object.fromEntries(STATE_ORDER.map((s) => [s, 0])) as Record<
      SubscriptionState,
      number
    >;
    const byPlan = new Map<string, Record<SubscriptionState, number>>();
    for (const row of rows) {
      const state = subscriptionState(row.subscription_status);
      counts[state] += row._count._all;
      // A cancelled subscription leaves the account on Free, so its plan is not known any more; it is counted, not put under a plan.
      if (state === 'cancelled' || row.subscription_tier === 'free') continue;
      const entry =
        byPlan.get(row.subscription_tier) ??
        (Object.fromEntries(STATE_ORDER.map((s) => [s, 0])) as Record<
          SubscriptionState,
          number
        >);
      entry[state] += row._count._all;
      byPlan.set(row.subscription_tier, entry);
    }
    const order = ['pro', 'max', 'ultra', 'enterprise'];
    return {
      counts,
      by_plan: [...byPlan]
        .map(([plan, states]) => ({ plan, ...states }))
        .sort(
          (a, b) =>
            (order.indexOf(a.plan) + 1 || 99) -
            (order.indexOf(b.plan) + 1 || 99),
        ),
    };
  }

  /** One row per person: an unpaid invoice in the last 90 days, a past-due account, or both. */
  private attention(
    invoices: {
      invoice_number: string;
      amount: unknown;
      currency: string;
      status: string;
      invoice_date: Date;
      billing: { user: Parameters<typeof personOf>[0] };
    }[],
    pastDue: (Parameters<typeof personOf>[0] & {
      subscription_status: string;
      billing: {
        amount: unknown;
        currency: string | null;
        billing_cycle: string | null;
        next_billing_date: Date | null;
        updated_at: Date;
      } | null;
    })[],
  ) {
    type Row = {
      person: ReturnType<typeof personOf>;
      status: string;
      state: SubscriptionState;
      invoices: {
        number: string;
        amount: number;
        currency: string;
        status: string;
        date: Date;
      }[];
      since: Date | null;
    };
    const rows = new Map<string, Row>();
    for (const person of pastDue)
      rows.set(person.id, {
        person: personOf(person),
        status: person.subscription_status,
        state: 'past_due',
        invoices: [],
        since: person.billing?.updated_at ?? null,
      });
    for (const invoice of invoices) {
      const user = invoice.billing.user;
      const row = rows.get(user.id) ?? {
        person: personOf(user),
        status: 'active',
        state: 'active' as SubscriptionState,
        invoices: [],
        since: null,
      };
      row.invoices.push({
        number: invoice.invoice_number,
        amount: cents(invoice.amount),
        currency: invoice.currency.toLowerCase(),
        status: invoice.status,
        date: invoice.invoice_date,
      });
      rows.set(user.id, row);
    }
    return [...rows.values()]
      .map((row) => ({
        ...row,
        // The oldest unpaid invoice, or when the account went past due, is how long it has waited.
        since:
          row.invoices.length > 0
            ? row.invoices[row.invoices.length - 1].date
            : row.since,
      }))
      .sort(
        (a, b) =>
          (a.since?.getTime() ?? Infinity) - (b.since?.getTime() ?? Infinity),
      );
  }

  private studentStates(
    rows: { status: string; _count: { _all: number } }[],
    expiredButVerified: number,
  ) {
    const counts = new Map<string, number>(
      ['verified', 'pending', 'rejected', 'expired'].map((s) => [s, 0]),
    );
    for (const row of rows)
      counts.set(row.status, (counts.get(row.status) ?? 0) + row._count._all);
    counts.set('verified', (counts.get('verified') ?? 0) - expiredButVerified);
    counts.set('expired', (counts.get('expired') ?? 0) + expiredButVerified);
    return [...counts].map(([status, count]) => ({ status, count }));
  }

  private async overrides(
    rows: {
      limits: Prisma.JsonValue;
      entitlements: Prisma.JsonValue;
      note: string | null;
      set_by: string | null;
      expires_at: Date | null;
      updated_at: Date;
      user: Parameters<typeof personOf>[0];
    }[],
  ) {
    const setters = [
      ...new Set(rows.map((row) => row.set_by).filter(Boolean)),
    ] as string[];
    const people = setters.length
      ? await this.prisma.user.findMany({
          where: { id: { in: setters } },
          select: { id: true, full_name: true, email: true },
        })
      : [];
    const names = new Map(people.map((p) => [p.id, p.full_name || p.email]));
    const keys = (value: Prisma.JsonValue) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.keys(value)
        : [];
    return rows.map((row) => ({
      person: personOf(row.user),
      limits: keys(row.limits),
      entitlements: keys(row.entitlements),
      note: row.note,
      set_by: row.set_by ? (names.get(row.set_by) ?? null) : null,
      expires_at: row.expires_at,
      updated_at: row.updated_at,
    }));
  }

  /** Invoices, newest first, searched by invoice number or the person's name, username, or address, and filtered by status. */
  async invoices(query: {
    q?: string;
    status?: string;
    page: number;
    limit: number;
  }) {
    const q = query.q?.trim();
    const status =
      query.status && INVOICE_STATUSES.test(query.status)
        ? query.status
        : undefined;
    const where: Prisma.InvoiceWhereInput = {
      ...(status ? { status } : {}),
      ...(q
        ? {
            OR: [
              { invoice_number: { contains: q, mode: 'insensitive' } },
              {
                billing: {
                  user: {
                    OR: [
                      { email: { contains: q, mode: 'insensitive' } },
                      { username: { contains: q, mode: 'insensitive' } },
                      { full_name: { contains: q, mode: 'insensitive' } },
                    ],
                  },
                },
              },
            ],
          }
        : {}),
    };
    const [total, rows, statuses] = await Promise.all([
      this.prisma.invoice.count({ where }),
      this.prisma.invoice.findMany({
        where,
        select: {
          id: true,
          invoice_number: true,
          amount: true,
          currency: true,
          status: true,
          invoice_date: true,
          paid_date: true,
          billing: { select: { user: { select: personFields } } },
        },
        orderBy: [{ invoice_date: 'desc' }, { id: 'asc' }],
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      }),
      this.prisma.invoice.groupBy({ by: ['status'], _count: { _all: true } }),
    ]);
    return {
      total,
      page: query.page,
      limit: query.limit,
      statuses: statuses
        .map((row) => ({ status: row.status, count: row._count._all }))
        .sort((a, b) => b.count - a.count),
      invoices: rows.map((row) => ({
        id: row.id,
        number: row.invoice_number,
        amount: cents(row.amount),
        currency: row.currency.toLowerCase(),
        status: row.status,
        invoice_date: row.invoice_date,
        paid_date: row.paid_date,
        person: personOf(row.billing.user),
      })),
    };
  }
}
