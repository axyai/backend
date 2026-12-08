import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BillingService } from './billing.service';
import { BillingController } from './billing.controller';
import type { StripeService } from './stripe.service';
import { CreateCheckoutDto } from './dto/billing.dto';
import {
  fakePrisma,
  ids,
  pipeBody,
  routesOf,
} from '../common/access/fake-prisma.testing-spec';

describe('billing', () => {
  const saved = { ...process.env };
  let service: BillingService;
  let stripe: {
    createCheckoutSession: jest.Mock;
    createPortalSession: jest.Mock;
    cancelSubscription: jest.Mock;
  };
  let mocks: ReturnType<typeof fakePrisma>['mocks'];

  beforeEach(() => {
    process.env.NODE_ENV = 'production';
    process.env.DOMAIN_NAME = 'axya.org';
    delete process.env.FRONTEND_URL;
    const fake = fakePrisma();
    mocks = fake.mocks;
    mocks.user.findUnique.mockResolvedValue({ email: 'a@example.org' });
    mocks.userBilling.findUnique.mockResolvedValue({
      id: 'billing',
      stripe_subscription_id: null,
    });
    stripe = {
      createCheckoutSession: jest.fn().mockResolvedValue({ id: 's', url: 'u' }),
      createPortalSession: jest.fn().mockResolvedValue('portal'),
      cancelSubscription: jest.fn(),
    };
    service = new BillingService(
      fake.prisma,
      stripe as unknown as StripeService,
      new ConfigService({
        STRIPE_PRICE_PRO_MONTHLY: 'price_pro_month',
        STRIPE_PRICE_PRO_YEARLY: 'price_pro_year',
      }),
    );
  });

  afterEach(() => {
    process.env = { ...saved };
  });

  it('has no route that sets a plan, a payment method, or an invoice', () => {
    const routes = routesOf(BillingController);
    expect(routes).not.toContain('POST subscription');
    expect(routes).not.toContain('POST invoices/test');
    expect(routes).not.toContain('PATCH payment-method');
    expect(routes).toEqual(
      expect.arrayContaining(['POST checkout', 'POST portal']),
    );
  });

  it('checks out only with a configured price', async () => {
    await expect(
      service.createCheckoutSession(ids.viewer, 'price_free_forever'),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(stripe.createCheckoutSession).not.toHaveBeenCalled();
  });

  it('sends people back only to the site itself', async () => {
    await expect(
      service.createCheckoutSession(
        ids.viewer,
        'price_pro_month',
        'https://evil.example/thanks',
      ),
    ).rejects.toThrow('must be on this site');
    await expect(
      service.createPortalSession(ids.viewer, 'https://axya.org.evil.example/'),
    ).rejects.toThrow('must be on this site');

    await service.createCheckoutSession(
      ids.viewer,
      'price_pro_month',
      'https://axya.org/settings?section=billing&checkout=success',
    );
    const args = stripe.createCheckoutSession.mock.calls[0] as string[];
    expect(args[3]).toBe(
      'https://axya.org/settings?section=billing&checkout=success',
    );
    expect(args[4]).toBe(
      'https://axya.org/settings?section=billing&checkout=cancelled',
    );
  });

  it('keeps successUrl in the checkout body and drops anything else', async () => {
    const dto = await pipeBody(CreateCheckoutDto, {
      priceId: 'price_pro_month',
      successUrl: 'https://axya.org/x',
      customer: 'cus_someone_else',
    });
    expect(dto).toEqual({
      priceId: 'price_pro_month',
      successUrl: 'https://axya.org/x',
    });
  });

  it('cancels only through Stripe, and never changes the plan by itself', async () => {
    await expect(service.cancelSubscription(ids.viewer)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(mocks.user.update).not.toHaveBeenCalled();
    expect(stripe.cancelSubscription).not.toHaveBeenCalled();

    mocks.userBilling.findUnique.mockResolvedValue({
      id: 'billing',
      stripe_subscription_id: 'sub_1',
    });
    await service.cancelSubscription(ids.viewer);
    expect(stripe.cancelSubscription).toHaveBeenCalledWith(ids.viewer);
    expect(mocks.user.update).not.toHaveBeenCalled();
  });
});
