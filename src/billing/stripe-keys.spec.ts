import { ConfigService } from '@nestjs/config';
import { fakePrisma } from '../common/access/fake-prisma.testing-spec';
import { StripeService } from './stripe.service';

const config = (env: Record<string, string>) =>
  ({ get: (name: string) => env[name] }) as unknown as ConfigService;

describe('Stripe without its keys', () => {
  it('lets the server start, and refuses only what needs Stripe, with 503', () => {
    const { prisma } = fakePrisma();
    const service = new StripeService(config({}), prisma);
    expect(() =>
      service.constructWebhookEvent(Buffer.from('{}'), 't=1,v1=x'),
    ).toThrow(
      expect.objectContaining({
        status: 503,
        message: 'Payments are not set up on this server.',
      }),
    );
  });

  it('refuses an event when the key is set but the webhook secret is not', () => {
    const { prisma } = fakePrisma();
    const service = new StripeService(
      config({ STRIPE_SECRET_KEY: 'sk_test_x' }),
      prisma,
    );
    expect(() =>
      service.constructWebhookEvent(Buffer.from('{}'), 't=1,v1=x'),
    ).toThrow(expect.objectContaining({ status: 503 }));
  });
});
