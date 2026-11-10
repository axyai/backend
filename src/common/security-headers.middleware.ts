import type { NextFunction, Request, Response } from 'express';

/**
 * Headers every answer from the API carries. The API serves data, never pages, so its content policy allows nothing to load or run, and nothing may frame it. Applied as app-wide middleware so tests that boot the app see the same headers as production.
 */
export function securityHeaders(
  _req: Request,
  res: Response,
  next: NextFunction,
): void {
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // The old browser filter this header controlled did more harm than good; 0 turns it off where it still exists.
  res.setHeader('X-XSS-Protection', '0');
  res.setHeader(
    'Strict-Transport-Security',
    'max-age=31536000; includeSubDomains; preload',
  );
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader(
    'Permissions-Policy',
    'camera=(), microphone=(), geolocation=(), payment=(), usb=(), bluetooth=()',
  );
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  );
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  // The site and the API are different hosts of one site, and the site reads the API with credentialed requests.
  res.setHeader('Cross-Origin-Resource-Policy', 'same-site');
  res.removeHeader('X-Powered-By');
  next();
}
