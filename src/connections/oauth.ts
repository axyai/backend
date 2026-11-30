/**
 * The parts of an OAuth round trip that need no network and no database, so each rule is unit tested: the state value and the hash it is stored under, the PKCE verifier and its S256 challenge, the exact redirect address for a provider (built from siteUrls(), never from a request), the path to return to afterwards, and the key that seals tokens at rest (CONNECTIONS_TOKEN_KEY, under its own derivation label so a model key sealed with the same secret does not open as a token).
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { siteUrls } from '../common/site';
import { MIN_SECRET_LENGTH, openSecret, sealSecret } from '../ai/ai-secrets';
import type { ProviderId } from './connection-providers';

/** A started round trip is good for this long. */
export const STATE_TTL_MS = 10 * 60_000;

const base64url = (bytes: Buffer) => bytes.toString('base64url');

/** A fresh state value: 32 random bytes, which the provider carries back unchanged. */
export function newState(): string {
  return base64url(randomBytes(32));
}

/** What a state value is stored under, so a read of the table gives nothing that can finish a round trip. */
export function stateId(state: string): string {
  return createHash('sha256').update(`axya-oauth-state:${state}`).digest('hex');
}

/** A state value as a provider returns it: 43 characters of base64url, nothing else. */
export function isStateValue(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
}

/** A PKCE verifier (43 characters, RFC 7636) and its S256 challenge. */
export function newPkce(): { verifier: string; challenge: string } {
  const verifier = base64url(randomBytes(32));
  return { verifier, challenge: pkceChallenge(verifier) };
}

export function pkceChallenge(verifier: string): string {
  return base64url(createHash('sha256').update(verifier).digest());
}

/** Whether two strings are equal, compared without leaking where they differ. */
export function sameValue(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** The one address a provider may send the browser back to: the site's own page for that provider. Registered exactly like this in each provider's console. */
export function redirectAddress(
  provider: ProviderId,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return `${siteUrls(env).frontend}/connect/${provider}`;
}

/** Where the page goes once the round trip ends: a path on the site itself, or null for anything else (another origin, a scheme, a protocol-relative address, a backslash a browser would read as a slash). */
export function safeReturnPath(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 512) return null;
  if (!value.startsWith('/') || value.startsWith('//')) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\\\u0000-\u001f]/.test(value)) return null;
  return value;
}

/** The key tokens are sealed under, or null when CONNECTIONS_TOKEN_KEY is missing or shorter than 32 characters (then nothing can be connected). */
export function tokenKey(secret: string | undefined | null): Buffer | null {
  if (!secret || secret.length < MIN_SECRET_LENGTH) return null;
  return createHash('sha256')
    .update(`axya-connection-token:${secret}`)
    .digest();
}

export const sealToken = sealSecret;
export const openToken = openSecret;

/** What a provider's token endpoint answered, as the service keeps it. */
export interface TokenSet {
  accessToken: string;
  refreshToken: string | null;
  /** Seconds until the access token expires; null when it does not. */
  expiresIn: number | null;
  refreshExpiresIn: number | null;
}

/** Why a provider refused or could not be reached, as the audit log and the connection's row keep it: never the provider's words, which may carry a token. */
export type ProviderFailure =
  'refused' | 'rate_limited' | 'provider_down' | 'unreachable' | 'malformed';

/** The kind of failure an HTTP status means. */
export function failureOfStatus(status: number | undefined): ProviderFailure {
  if (status === undefined) return 'unreachable';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'provider_down';
  return 'refused';
}

export class ProviderError extends Error {
  constructor(
    readonly kind: ProviderFailure,
    /** A sentence for the person; never the provider's own text. */
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}
