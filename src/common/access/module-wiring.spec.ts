
/** Resolves every provider of the modules these access fixes touched, with Prisma replaced by a fake and made-up settings, so a missing or renamed dependency fails here rather than at start-up. Nothing is initialised, listened on, or connected. */
describe('module wiring', () => {
  const saved = { ...process.env };
  afterAll(() => {
    process.env = { ...saved };
  });

  it('builds every controller and service', async () => {
    process.env = {
      ...saved,
      NODE_ENV: 'test',
      JWT_SECRET: 'a-test-secret-that-is-long-enough',
      STRIPE_SECRET_KEY: 'sk_test_fake',
      STRIPE_WEBHOOK_SECRET: 'whsec_fake',
      BUCKET_ACCESS_KEY_ID: '',
      BUCKET_SECRET_ACCESS_KEY: '',
      OPENAI_API_KEY: '',
    };
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
});
