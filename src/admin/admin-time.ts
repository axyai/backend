/** Time windows and number reading shared by the panel's Billing and Operations reads: UTC days, a window that ends with today, and a count or sum as Postgres returns it (bigint, numeric) read as a number. */

export const DAY = 86_400_000;

/** The first moment of the UTC day `days - 1` days ago, so a window of 30 days ends with today. */
export function windowStart(days: number, now = Date.now()): Date {
  const start = new Date(now - (days - 1) * DAY);
  start.setUTCHours(0, 0, 0, 0);
  return start;
}

/** Every UTC day of the window as YYYY-MM-DD, oldest first. */
export function daysOf(days: number, now = Date.now()): string[] {
  const start = windowStart(days, now).getTime();
  return Array.from({ length: days }, (_, i) =>
    new Date(start + i * DAY).toISOString().slice(0, 10),
  );
}

/** The first moment of the current UTC month. */
export function monthStart(now = Date.now()): Date {
  const date = new Date(now);
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
}

export const num = (value: unknown): number => {
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'number') return value;
  if (typeof value === 'string') return Number(value) || 0;
  if (value && typeof value === 'object' && 'toNumber' in value)
    return (value as { toNumber: () => number }).toNumber();
  return 0;
};

/** Money to the cent, so sums of numeric rows never show floating-point dust. */
export const cents = (value: unknown): number =>
  Math.round(num(value) * 100) / 100;

/** The fields every list in the panel shows for a person, and links by. */
export const personFields = {
  id: true,
  full_name: true,
  username: true,
  email: true,
  avatar_url: true,
  subscription_tier: true,
} as const;

export interface PersonRef {
  id: string;
  full_name: string;
  username: string;
  email: string;
  avatar_url: string | null;
  subscription_tier: string;
}

export const personOf = (row: PersonRef) => ({
  id: row.id,
  full_name: row.full_name,
  username: row.username,
  email: row.email,
  avatar_url: row.avatar_url,
  plan: row.subscription_tier,
});
