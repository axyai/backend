/**
 * The unsubscribe link in a notification email: a token that names one person and one category, signed with a key derived from JWT_SECRET (HMAC-SHA-256, so it cannot be forged or changed), good for 90 days, with an id so each link works once (notification_unsubscribes). Pressing it needs no sign-in.
 */
import { createHmac, randomUUID, timingSafeEqual } from 'crypto';
import { isCategory, type Category } from './notification-kinds';

export const UNSUBSCRIBE_DAYS = 90;

export interface UnsubscribeClaims {
  /** The person. */
  u: string;
  /** The category the link turns off. */
  c: Category;
  /** The link's own id. */
  i: string;
  /** When it stops working, seconds since 1970. */
  e: number;
}

const keyFor = (secret: string) =>
  createHmac('sha256', secret)
    .update('axya notification unsubscribe v1')
    .digest();

export function signUnsubscribe(
  secret: string,
  userId: string,
  category: Category,
  now = Date.now(),
): string {
  const claims: UnsubscribeClaims = {
    u: userId,
    c: category,
    i: randomUUID(),
    e: Math.floor(now / 1000) + UNSUBSCRIBE_DAYS * 86_400,
  };
  const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const mac = createHmac('sha256', keyFor(secret))
    .update(body)
    .digest('base64url');
  return `${body}.${mac}`;
}

export type UnsubscribeCheck =
  | { ok: true; claims: UnsubscribeClaims }
  | { ok: false; reason: 'invalid' | 'expired' };

export function readUnsubscribe(
  secret: string,
  token: unknown,
  now = Date.now(),
): UnsubscribeCheck {
  if (typeof token !== 'string' || token.length > 600)
    return { ok: false, reason: 'invalid' };
  const [body, mac, extra] = token.split('.');
  if (!body || !mac || extra !== undefined)
    return { ok: false, reason: 'invalid' };
  const expected = createHmac('sha256', keyFor(secret)).update(body).digest();
  const given = Buffer.from(mac, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected))
    return { ok: false, reason: 'invalid' };
  let claims: UnsubscribeClaims;
  try {
    claims = JSON.parse(
      Buffer.from(body, 'base64url').toString('utf8'),
    ) as UnsubscribeClaims;
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  if (
    typeof claims.u !== 'string' ||
    typeof claims.i !== 'string' ||
    typeof claims.e !== 'number' ||
    !isCategory(claims.c) ||
    claims.c === 'security'
  )
    return { ok: false, reason: 'invalid' };
  if (claims.e * 1000 <= now) return { ok: false, reason: 'expired' };
  return { ok: true, claims };
}
