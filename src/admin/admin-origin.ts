import { siteDomain } from '../common/site';

/**
 * Whether a browser origin may call the operators' routes: the admin host (https://admin.<DOMAIN_NAME>) always, and outside production http://localhost and http://127.0.0.1 on any port, where the panel is served at /admin. A request without an Origin header (a script with a token) passes, because the token and the guard decide; the global CORS rule (common/cors.ts) still applies to every other route as before.
 */
export function isAdminOrigin(
  origin: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!origin) return true;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  if (env.NODE_ENV !== 'production' && url.protocol === 'http:') {
    if (host === 'localhost' || host === '127.0.0.1') return true;
  }
  return url.protocol === 'https:' && host === `admin.${siteDomain(env)}`;
}
