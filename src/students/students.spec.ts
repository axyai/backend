import { createHmac } from 'crypto';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import {
  BadRequestException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  STUDENT_MESSAGES,
  StudentsService,
  NOTICE_DAYS,
} from './students.service';
import {
  REFERENCE_KEY,
  SheerIdVerifier,
  sheerIdOutcome,
  sheerIdSigned,
} from './sheerid';
import { TestVerifier } from './test-verifier';
import { studentCoupon, STUDENT_YEAR_MS } from './student-pricing';
import type { StudentVerifier, VerifierOutcome } from './student-verifier';
import type { PrismaService } from '../prisma/prisma.service';
import type { StripeService } from '../billing/stripe.service';
import type { NotificationsService } from '../notifications/notifications.service';
import { BillingService } from '../billing/billing.service';
import { fakePrisma } from '../common/access/fake-prisma.testing-spec';

type Row = Record<string, unknown>;
type Where = Record<string, unknown>;

function matches(row: Row, where: Where = {}): boolean {
  return Object.entries(where).every(([field, want]) => {
    if (field === 'NOT') return !matches(row, want as Where);
    const have = row[field] ?? null;
    if (want instanceof Date)
      return have instanceof Date && have.getTime() === want.getTime();
    if (want && typeof want === 'object') {
      const rule = want as { gt?: Date; lte?: Date; not?: unknown };
      if ('not' in rule) return have !== (rule.not ?? null);
      return (
        (rule.gt === undefined ||
          (have !== null && (have as Date) > rule.gt)) &&
        (rule.lte === undefined ||
          (have !== null && (have as Date) <= rule.lte))
      );
    }
    return have === (want ?? null);
  });
}

/** student_verifications in memory, with the conditional updates the service depends on. */
function table() {
  const rows: Row[] = [];
  let n = 0;
  const find = (where: Where) => rows.find((r) => matches(r, where)) ?? null;
  const studentVerification = {
    findUnique: (args: { where: Where }) => Promise.resolve(find(args.where)),
    findMany: (args: { where: Where }) =>
      Promise.resolve(rows.filter((r) => matches(r, args.where))),
    upsert: (args: { where: Where; create: Row; update: Row }) => {
      const row = find(args.where);
      if (row) Object.assign(row, args.update);
      else
        rows.push({
          id: `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
          status: 'pending',
          provider_ref: null,
          verified_at: null,
          expires_at: null,
          notice_sent_at: null,
          discount_applied_at: null,
          discount_ended_at: null,
          ...args.create,
        });
      return Promise.resolve(find(args.where));
    },
    updateMany: (args: { where: Where; data: Row }) => {
      const hit = rows.filter((r) => matches(r, args.where));
      for (const row of hit) Object.assign(row, args.data);
      return Promise.resolve({ count: hit.length });
    },
  };
  return { rows, prisma: { studentVerification } as unknown as PrismaService };
}

const NOW = new Date('2026-11-12T12:00:00Z');
const DAY = 86_400_000;

function setup(
  options: {
    verifier?: StudentVerifier | null;
    env?: Record<string, string>;
  } = {},
) {
  const store = table();
  const stripe = {
    applyStudentDiscount: jest.fn().mockResolvedValue(true),
    removeStudentDiscount: jest.fn().mockResolvedValue(true),
  };
  const raise = jest.fn().mockResolvedValue(null);
  const service = new StudentsService(
    store.prisma,
    new ConfigService({
      NODE_ENV: 'development',
      STRIPE_STUDENT_COUPON_ID: 'student-half',
      ...options.env,
    }),
    stripe as unknown as StripeService,
    { raise } as unknown as NotificationsService,
    options.verifier === null ? undefined : options.verifier,
  );
  service.now = () => NOW;
  return { ...store, service, stripe, raise };
}

/** A verifier that sends the person to a form and answers lookups from `outcomes`. */
function formVerifier(outcomes: Record<string, Partial<VerifierOutcome>> = {}) {
  return {
    name: 'sheerid',
    start: jest.fn((reference: string) =>
      Promise.resolve({
        url: `https://verify.example/?ref=${reference}`,
        outcome: null,
      }),
    ),
    lookup: jest.fn((providerRef: string) =>
      outcomes[providerRef]
        ? Promise.resolve({
            providerRef,
            reference: null,
            verified: false,
            ...outcomes[providerRef],
          })
        : Promise.reject(new Error('unknown')),
    ),
    signed: jest.fn((body: Buffer, signature?: string) => signature === 'good'),
  } satisfies StudentVerifier;
}

describe('student verification', () => {
  it('verifies at once with the development verifier, for a year, and keeps no document', async () => {
    const t = setup();
    expect(await t.service.state('gauss')).toMatchObject({
      available: true,
      status: 'none',
      can_verify: true,
    });
    const answer = await t.service.start('gauss');
    expect(answer).toMatchObject({
      url: null,
      status: 'verified',
      can_verify: false,
      verifier: 'test',
      verified_until: new Date(NOW.getTime() + STUDENT_YEAR_MS).toISOString(),
    });
    // The row holds the outcome and nothing about the person or their school.
    expect(Object.keys(t.rows[0]).sort()).toEqual(
      [
        'id',
        'user_id',
        'status',
        'provider',
        'provider_ref',
        'started_at',
        'verified_at',
        'expires_at',
        'notice_sent_at',
        'discount_applied_at',
        'discount_ended_at',
      ].sort(),
    );
  });

  it('never has the development verifier in production, and offers nothing there without SheerID', async () => {
    expect(() => new TestVerifier(true)).toThrow(
      'does not exist in production',
    );
    const t = setup({ verifier: null, env: { NODE_ENV: 'production' } });
    expect(t.service.verifier).toBeNull();
    expect(await t.service.state('gauss')).toMatchObject({
      available: false,
      can_verify: false,
    });
    await expect(t.service.start('gauss')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });

  it('uses SheerID when it is set up, in production and out of it', () => {
    const env = {
      SHEERID_PROGRAM_ID: 'program',
      SHEERID_ACCESS_TOKEN: 'token',
      SHEERID_WEBHOOK_SECRET: 'secret',
    };
    for (const NODE_ENV of ['production', 'development'])
      expect(
        setup({ verifier: null, env: { ...env, NODE_ENV } }).service.verifier
          ?.name,
      ).toBe('sheerid');
  });

  it("sends the person to the verifier's form with Axya's reference, and records the outcome the verifier gives on return", async () => {
    const verifier = formVerifier();
    const t = setup({ verifier });
    const started = await t.service.start('gauss');
    const reference = String(t.rows[0].id);
    expect(started).toMatchObject({
      status: 'pending',
      url: `https://verify.example/?ref=${reference}`,
    });
    verifier.lookup.mockResolvedValueOnce({
      providerRef: 'v-1234567890',
      reference,
      verified: true,
    });
    expect(await t.service.confirm('gauss', 'v-1234567890')).toMatchObject({
      status: 'verified',
    });
    expect(t.rows[0]).toMatchObject({
      provider_ref: 'v-1234567890',
      status: 'verified',
    });
    // The coupon goes on a subscription the student already has.
    expect(t.stripe.applyStudentDiscount).toHaveBeenCalledWith(
      'gauss',
      'student-half',
    );
    expect(t.rows[0].discount_applied_at).toEqual(NOW);
  });

  it("refuses another account's verification and one that was not confirmed", async () => {
    const verifier = formVerifier();
    const t = setup({ verifier });
    await t.service.start('gauss');
    const reference = String(t.rows[0].id);
    verifier.lookup.mockResolvedValueOnce({
      providerRef: 'v-1234567890',
      reference,
      verified: true,
    });
    await expect(t.service.confirm('riemann', 'v-1234567890')).rejects.toThrow(
      STUDENT_MESSAGES.notYours,
    );
    verifier.lookup.mockResolvedValueOnce({
      providerRef: 'v-1234567890',
      reference,
      verified: false,
    });
    await expect(
      t.service.confirm('gauss', 'v-1234567890'),
    ).rejects.toBeInstanceOf(BadRequestException);
    verifier.lookup.mockResolvedValueOnce({
      providerRef: 'v-1234567890',
      reference: null,
      verified: true,
    });
    await expect(
      t.service.confirm('gauss', 'v-1234567890'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(t.rows[0].status).toBe('pending');
  });

  it('takes a signed webhook, reads the outcome from the verifier, and records it once', async () => {
    const verifier = formVerifier();
    const t = setup({ verifier });
    await t.service.start('gauss');
    const reference = String(t.rows[0].id);
    const body = Buffer.from(
      JSON.stringify({
        verificationId: 'v-1234567890',
        notifierEventType: 'SUCCESS',
      }),
    );
    await expect(t.service.webhook(body, 'forged')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(verifier.lookup).not.toHaveBeenCalled();
    verifier.lookup.mockResolvedValue({
      providerRef: 'v-1234567890',
      reference,
      verified: true,
    });
    expect(await t.service.webhook(body, 'good')).toEqual({
      received: true,
      recorded: true,
    });
    // The return address arriving after the webhook changes nothing.
    expect(await t.service.webhook(body, 'good')).toEqual({
      received: true,
      recorded: false,
    });
    expect(t.stripe.applyStudentDiscount).toHaveBeenCalledTimes(1);
  });

  it('lets a student verify again only in the last two weeks, keeping the current year until the new one is confirmed', async () => {
    const t = setup();
    await t.service.start('gauss');
    const until = t.rows[0].expires_at as Date;
    expect((await t.service.start('gauss')).can_verify).toBe(false);
    expect(t.rows[0].expires_at).toEqual(until);
    t.service.now = () => new Date(until.getTime() - (NOTICE_DAYS - 1) * DAY);
    const state = await t.service.state('gauss');
    expect(state).toMatchObject({ status: 'verified', can_verify: true });
    await t.service.start('gauss');
    expect((t.rows[0].expires_at as Date).getTime()).toBe(
      until.getTime() - (NOTICE_DAYS - 1) * DAY + STUDENT_YEAR_MS,
    );
  });

  it('tells the student once, two weeks before it lapses, then lapses it and takes the coupon off their subscription', async () => {
    const t = setup();
    await t.service.start('gauss');
    t.rows[0].discount_applied_at = NOW;
    const until = t.rows[0].expires_at as Date;
    t.service.now = () => new Date(until.getTime() - 20 * DAY);
    expect(await t.service.sweep()).toEqual({
      noticed: 0,
      lapsed: 0,
      removed: 0,
    });
    t.service.now = () => new Date(until.getTime() - 10 * DAY);
    expect(await t.service.sweep()).toEqual({
      noticed: 1,
      lapsed: 0,
      removed: 0,
    });
    expect(await t.service.sweep()).toEqual({
      noticed: 0,
      lapsed: 0,
      removed: 0,
    });
    expect(t.raise).toHaveBeenCalledTimes(1);
    expect(t.raise).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'gauss',
        kind: 'plan.student_ending',
        link: '/settings?section=billing',
        title: `Your student price ends on ${until.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })}`,
      }),
    );
    // Stripe cannot be asked: lapsed, and the coupon is taken off on a later run.
    t.service.now = () => new Date(until.getTime() + 1_000);
    t.stripe.removeStudentDiscount.mockRejectedValueOnce(
      new Error('stripe down'),
    );
    expect(await t.service.sweep()).toEqual({
      noticed: 0,
      lapsed: 1,
      removed: 0,
    });
    expect(await t.service.state('gauss')).toMatchObject({
      status: 'expired',
      can_verify: true,
    });
    expect(await t.service.sweep()).toEqual({
      noticed: 0,
      lapsed: 0,
      removed: 1,
    });
    expect(t.stripe.removeStudentDiscount).toHaveBeenLastCalledWith(
      'gauss',
      'student-half',
    );
    expect(await t.service.sweep()).toEqual({
      noticed: 0,
      lapsed: 0,
      removed: 0,
    });
  });

  it('offers a verification started and left again after a day', async () => {
    const t = setup({ verifier: formVerifier() });
    await t.service.start('gauss');
    expect((await t.service.state('gauss')).status).toBe('pending');
    t.service.now = () => new Date(NOW.getTime() + DAY + 1);
    expect(await t.service.state('gauss')).toMatchObject({
      status: 'none',
      can_verify: true,
    });
  });
});

describe('student price at checkout', () => {
  it('puts the student coupon on the checkout only for a verified student whose year has not lapsed', async () => {
    const t = setup();
    const get = (name: string) =>
      name === 'STRIPE_STUDENT_COUPON_ID' ? 'student-half' : undefined;
    expect(await studentCoupon(t.prisma, get, 'gauss', NOW)).toBeNull();
    await t.service.start('gauss');
    expect(await studentCoupon(t.prisma, get, 'gauss', NOW)).toBe(
      'student-half',
    );
    expect(
      await studentCoupon(t.prisma, () => undefined, 'gauss', NOW),
    ).toBeNull();
    const after = new Date((t.rows[0].expires_at as Date).getTime() + 1);
    expect(await studentCoupon(t.prisma, get, 'gauss', after)).toBeNull();
  });

  it('sends the coupon to Stripe with the checkout and notes it', async () => {
    const saved = { ...process.env };
    process.env.NODE_ENV = 'production';
    process.env.DOMAIN_NAME = 'axya.org';
    delete process.env.FRONTEND_URL;
    try {
      const fake = fakePrisma();
      fake.mocks.user.findUnique.mockResolvedValue({
        email: 'gauss@example.org',
      });
      fake.mocks.studentVerification.findUnique.mockResolvedValue({
        status: 'verified',
        expires_at: new Date(Date.now() + DAY),
      });
      fake.mocks.studentVerification.updateMany.mockResolvedValue({ count: 1 });
      const stripe = {
        createCheckoutSession: jest
          .fn()
          .mockResolvedValue({ id: 's', url: 'u' }),
      };
      const billing = new BillingService(
        fake.prisma,
        stripe as unknown as StripeService,
        new ConfigService({
          STRIPE_PRICE_PRO_MONTHLY: 'price_pro_month',
          STRIPE_STUDENT_COUPON_ID: 'student-half',
        }),
      );
      await billing.createCheckoutSession('gauss', 'price_pro_month');
      expect(stripe.createCheckoutSession).toHaveBeenLastCalledWith(
        'gauss',
        'gauss@example.org',
        'price_pro_month',
        expect.any(String),
        expect.any(String),
        'student-half',
      );
      expect(fake.mocks.studentVerification.updateMany).toHaveBeenCalled();
      fake.mocks.studentVerification.findUnique.mockResolvedValue(null);
      await billing.createCheckoutSession('gauss', 'price_pro_month');
      expect(stripe.createCheckoutSession).toHaveBeenLastCalledWith(
        'gauss',
        'gauss@example.org',
        'price_pro_month',
        expect.any(String),
        expect.any(String),
        undefined,
      );
    } finally {
      process.env = saved;
    }
  });
});

describe('SheerID', () => {
  const settings = {
    programId: 'prog-1',
    accessToken: 'token-1',
    webhookSecret: 'secret-1',
  };

  it("opens SheerID's form for the program with Axya's reference as metadata, and nothing about the person", async () => {
    const { url } = await new SheerIdVerifier(settings).start('ref-1');
    const address = new URL(String(url));
    expect(address.origin).toBe('https://services.sheerid.com');
    expect(address.pathname).toBe('/verify/prog-1/');
    expect([...address.searchParams.keys()]).toEqual([REFERENCE_KEY]);
    expect(address.searchParams.get(REFERENCE_KEY)).toBe('ref-1');
  });

  it('accepts only the lowercase hex HMAC-SHA256 of the raw body under the secret', () => {
    const body = Buffer.from('{"verificationId":"abc"}');
    const good = createHmac('sha256', 'secret-1').update(body).digest('hex');
    expect(sheerIdSigned('secret-1', body, good)).toBe(true);
    expect(
      sheerIdSigned('secret-1', Buffer.from('{"verificationId":"abd"}'), good),
    ).toBe(false);
    expect(sheerIdSigned('other', body, good)).toBe(false);
    expect(sheerIdSigned('secret-1', body, undefined)).toBe(false);
    expect(sheerIdSigned('', body, good)).toBe(false);
  });

  it('counts a verification only at the success step of this program', () => {
    const details = (programId: string, currentStep: string) => ({
      programId,
      lastResponse: { currentStep },
      metadata: { [REFERENCE_KEY]: 'ref-1' },
    });
    expect(sheerIdOutcome(details('prog-1', 'success'), 'prog-1', 'v')).toEqual(
      { providerRef: 'v', reference: 'ref-1', verified: true },
    );
    expect(
      sheerIdOutcome(details('prog-1', 'docUpload'), 'prog-1', 'v').verified,
    ).toBe(false);
    expect(
      sheerIdOutcome(details('another', 'success'), 'prog-1', 'v').verified,
    ).toBe(false);
    expect(sheerIdOutcome(null, 'prog-1', 'v')).toEqual({
      providerRef: 'v',
      reference: null,
      verified: false,
    });
  });

  it('reads the details with the access token, and refuses an id SheerID never gives', async () => {
    const get = jest.spyOn(axios, 'get').mockResolvedValue({
      data: {
        programId: 'prog-1',
        lastResponse: { currentStep: 'success' },
        metadata: { [REFERENCE_KEY]: 'ref-1' },
      },
    });
    try {
      const verifier = new SheerIdVerifier(settings);
      expect(await verifier.lookup('5f1b2c3d4e5f6a7b8c9d0e1f')).toMatchObject({
        verified: true,
        reference: 'ref-1',
      });
      expect(get.mock.calls[0][0]).toBe(
        'https://services.sheerid.com/rest/v2/verification/5f1b2c3d4e5f6a7b8c9d0e1f/details',
      );
      expect(get.mock.calls[0][1]?.headers).toEqual({
        Authorization: 'Bearer token-1',
      });
      await expect(verifier.lookup('../../admin')).rejects.toThrow('unknown');
      expect(get).toHaveBeenCalledTimes(1);
    } finally {
      get.mockRestore();
    }
  });
});
