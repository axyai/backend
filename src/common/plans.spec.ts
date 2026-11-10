import { configuredPrices, planOfPrice, priceSetting } from './plans';

const read = (env: Record<string, string>) => (name: string) => env[name];

describe('plans', () => {
  it('names each price setting after its plan and interval', () => {
    expect(priceSetting('pro', 'month')).toBe('STRIPE_PRO_MONTHLY_PRICE_ID');
    expect(priceSetting('ultra', 'year')).toBe('STRIPE_ULTRA_YEARLY_PRICE_ID');
  });

  it('lists only the prices that are set, and maps a price back to its plan', () => {
    const env = read({
      STRIPE_PRO_MONTHLY_PRICE_ID: 'price_pro_m',
      STRIPE_MAX_YEARLY_PRICE_ID: 'price_max_y',
      STRIPE_ULTRA_MONTHLY_PRICE_ID: '',
    });
    expect(configuredPrices(env)).toEqual([
      { plan: 'pro', interval: 'month', price_id: 'price_pro_m' },
      { plan: 'max', interval: 'year', price_id: 'price_max_y' },
    ]);
    expect(planOfPrice(env, 'price_max_y')).toBe('max');
    expect(planOfPrice(env, 'price_unknown')).toBe('free');
  });

  it('still reads the old names of the Pro prices, and prefers the new ones', () => {
    expect(
      configuredPrices(read({ STRIPE_PRICE_PRO_MONTHLY: 'old_pro_m' })),
    ).toEqual([{ plan: 'pro', interval: 'month', price_id: 'old_pro_m' }]);
    expect(
      configuredPrices(
        read({
          STRIPE_PRICE_PRO_MONTHLY: 'old_pro_m',
          STRIPE_PRO_MONTHLY_PRICE_ID: 'new_pro_m',
        }),
      )[0].price_id,
    ).toBe('new_pro_m');
  });
});
