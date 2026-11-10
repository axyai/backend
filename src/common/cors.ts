import { LEGACY_DOMAINS, siteDomain } from './site';

/**
 * Which browser origins may call the API, derived from DOMAIN_NAME. Allowed: https on the domain itself and any subdomain of it (and, for now, on the domain the product had before its rename). Outside production, http://localhost, its subdomains, and http://127.0.0.1 on any port are allowed too. Requests with no Origin header (curl, server to server) pass through, which is what non-browser clients need.
 *
 * Read at request time, not import time, because a gateway decorator is evaluated before the env file is loaded.
 */
export function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) return true;

  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }

  const host = url.hostname.toLowerCase();
  if (process.env.NODE_ENV !== 'production' && url.protocol === 'http:') {
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host.endsWith('.localhost')
    ) {
      return true;
    }
  }

  if (url.protocol !== 'https:') return false;
  return [siteDomain(), ...LEGACY_DOMAINS].some(
    (domain) => host === domain || host.endsWith(`.${domain}`),
  );
}

/** The shape both Express's cors and a WebSocket gateway's cors option accept. */
export function corsOriginCallback(
  origin: string | undefined,
  callback: (err: Error | null, allow?: boolean) => void,
): void {
  callback(null, isAllowedOrigin(origin));
}
