/**
 * Axya's plans, in one place. Free needs no price. Pro, Max, and Ultra each have a monthly and a yearly Stripe price, named STRIPE_<PLAN>_<INTERVAL>_PRICE_ID in the environment. Enterprise is arranged by hand and never bought through checkout. Everything that asks "which plan is this price" or "what can be bought" reads this file.
 */
export const PAID_PLANS = ['pro', 'max', 'ultra'] as const;
export type PaidPlan = (typeof PAID_PLANS)[number];
export type Plan = 'free' | PaidPlan | 'enterprise';

export const BILLING_INTERVALS = ['month', 'year'] as const;
export type BillingInterval = (typeof BILLING_INTERVALS)[number];

export interface ConfiguredPrice {
  plan: PaidPlan;
  interval: BillingInterval;
  price_id: string;
}

type Read = (name: string) => string | undefined;

export function priceSetting(plan: PaidPlan, interval: BillingInterval) {
  return `STRIPE_${plan.toUpperCase()}_${interval === 'month' ? 'MONTHLY' : 'YEARLY'}_PRICE_ID`;
}

/** The names the Pro prices had before the plans were renamed; read until every environment uses the new names. */
function legacyPriceSetting(plan: PaidPlan, interval: BillingInterval) {
  return plan === 'pro'
    ? `STRIPE_PRICE_PRO_${interval === 'month' ? 'MONTHLY' : 'YEARLY'}`
    : undefined;
}

/** Every plan and interval that has a Stripe price set, which is exactly what a person can check out with. */
export function configuredPrices(read: Read): ConfiguredPrice[] {
  const prices: ConfiguredPrice[] = [];
  for (const plan of PAID_PLANS) {
    for (const interval of BILLING_INTERVALS) {
      const legacy = legacyPriceSetting(plan, interval);
      const price_id =
        read(priceSetting(plan, interval)) || (legacy ? read(legacy) : '');
      if (price_id) prices.push({ plan, interval, price_id });
    }
  }
  return prices;
}

/** The plan a Stripe price belongs to, or free for a price this server does not know. */
export function planOfPrice(read: Read, priceId: string): Plan {
  return (
    configuredPrices(read).find((price) => price.price_id === priceId)?.plan ??
    'free'
  );
}
