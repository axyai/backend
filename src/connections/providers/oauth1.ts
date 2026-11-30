/**
 * OAuth 1.0a request signing with HMAC-SHA1 (RFC 5849), which Zotero's round trip uses. Small enough to keep here rather than take a library for: percent-encoding as section 3.6 defines it, the signature base string of section 3.4.1 (the method, the address without its query, and every parameter sorted), the key of the client secret and the token secret, and the Authorization header that carries it all. The nonce and the time are passed in by tests and made fresh otherwise.
 */
import { createHmac, randomBytes } from 'node:crypto';

/** Percent-encoding as RFC 5849 section 3.6 has it: everything but letters, digits, and `-._~`, in UTF-8, with upper-case hex. */
export function percent(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** The address as the base string has it: scheme and host lower-cased, a default port dropped, the path kept, no query and no fragment. */
function baseUri(url: URL): string {
  const port =
    url.port &&
    !(
      (url.protocol === 'https:' && url.port === '443') ||
      (url.protocol === 'http:' && url.port === '80')
    )
      ? `:${url.port}`
      : '';
  return `${url.protocol.toLowerCase()}//${url.hostname.toLowerCase()}${port}${url.pathname}`;
}

/** The parameters, encoded, sorted by name and then by value, and joined (section 3.4.1.3.2). */
export function normalizedParameters(params: Array<[string, string]>): string {
  return params
    .map(([name, value]) => [percent(name), percent(value)] as const)
    .sort(([a, x], [b, y]) =>
      a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0,
    )
    .map(([name, value]) => `${name}=${value}`)
    .join('&');
}

/** The signature base string: the method, the base address, and the parameters of the query, the form body, and the protocol together. */
export function signatureBase(
  method: string,
  address: string,
  params: Array<[string, string]>,
): string {
  const url = new URL(address);
  const all: Array<[string, string]> = [
    ...url.searchParams.entries(),
    ...params,
  ];
  return [
    method.toUpperCase(),
    percent(baseUri(url)),
    percent(normalizedParameters(all)),
  ].join('&');
}

export function hmacSha1(
  base: string,
  clientSecret: string,
  tokenSecret: string,
): string {
  return createHmac('sha1', `${percent(clientSecret)}&${percent(tokenSecret)}`)
    .update(base)
    .digest('base64');
}

export interface Oauth1Request {
  method: 'GET' | 'POST';
  url: string;
  clientKey: string;
  clientSecret: string;
  token?: string;
  tokenSecret?: string;
  /** Sent when asking for a request token. */
  callback?: string;
  /** Sent when trading a request token for an access token. */
  verifier?: string;
  /** Form parameters in the body, which are signed too. */
  form?: Record<string, string>;
  nonce?: string;
  timestamp?: number;
}

/** The protocol parameters of a signed request, the signature among them. */
export function oauth1Parameters(
  request: Oauth1Request,
): Array<[string, string]> {
  const protocol: Array<[string, string]> = [
    ['oauth_consumer_key', request.clientKey],
    ['oauth_nonce', request.nonce ?? randomBytes(16).toString('hex')],
    ['oauth_signature_method', 'HMAC-SHA1'],
    [
      'oauth_timestamp',
      String(request.timestamp ?? Math.floor(Date.now() / 1000)),
    ],
    ['oauth_version', '1.0'],
  ];
  if (request.token) protocol.push(['oauth_token', request.token]);
  if (request.callback !== undefined)
    protocol.push(['oauth_callback', request.callback]);
  if (request.verifier !== undefined)
    protocol.push(['oauth_verifier', request.verifier]);
  const signature = hmacSha1(
    signatureBase(request.method, request.url, [
      ...protocol,
      ...Object.entries(request.form ?? {}),
    ]),
    request.clientSecret,
    request.tokenSecret ?? '',
  );
  return [...protocol, ['oauth_signature', signature]];
}

/** The Authorization header of a signed request (section 3.5.1). */
export function oauth1Header(request: Oauth1Request): string {
  return `OAuth ${oauth1Parameters(request)
    .map(([name, value]) => `${percent(name)}="${percent(value)}"`)
    .join(', ')}`;
}
