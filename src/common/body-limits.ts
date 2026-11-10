/**
 * How large a request's JSON body may be, by route. The body is read and parsed before the rate limit and the sign-in check run, so the limit is what bounds the work a request can make the server do before anyone has looked at who sent it: one 40 MB body holds the whole server for about half a second. Routes anyone can call without signing in take small bodies; one route takes a whole parsed document; everything else takes what its largest body needs (a panel's content of 2 MB, a library import of 2,000,000 characters).
 */
export type BodyTier = 'small' | 'normal' | 'large';

export const BODY_LIMITS: Record<BodyTier, string> = {
  small: '256kb',
  normal: '8mb',
  large: '50mb',
};

/** Routes that answer without a session: sign-in and sign-up, the contact form, the unsubscribe link, and Stripe's and the student verifier's webhooks (an event is a few kilobytes). */
const PUBLIC_PREFIXES = [
  '/auth/',
  '/contact',
  '/notifications/unsubscribe',
  '/billing/webhook',
  '/students/webhook',
];

/** `PUT /pdfs/:id/parsed-markdown` stores a whole document's parsed pages. */
const PARSED_DOCUMENT = /^\/pdfs\/[^/]+\/parsed-markdown\/?$/;

export function bodyTier(url: string): BodyTier {
  const path = url.split('?')[0];
  if (PARSED_DOCUMENT.test(path)) return 'large';
  if (
    PUBLIC_PREFIXES.some(
      (prefix) =>
        path === prefix ||
        path.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`),
    )
  )
    return 'small';
  return 'normal';
}
