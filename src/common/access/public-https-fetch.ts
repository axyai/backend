/**
 * Downloads a file from an address a third party chose (a DOI's open-access link, a publisher's redirect) without letting that address reach inside our network. Only https on port 443; every address the name resolves to must be public; the connection goes to the address that was checked, so a second DNS answer cannot swap it; redirects are followed by hand, each hop checked the same way, at most five; the body is capped and the whole download has a deadline.
 */
import { lookup as dnsLookup } from 'node:dns/promises';
import * as https from 'node:https';
import type { IncomingHttpHeaders } from 'node:http';
import { BlockList, isIP } from 'node:net';

export class PublicFetchError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'PublicFetchError';
  }
}

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export type Resolver = (hostname: string) => Promise<ResolvedAddress[]>;

export interface PublicResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: AsyncIterable<Buffer>;
  destroy(): void;
}

export type Requester = (
  url: URL,
  address: ResolvedAddress,
  options: {
    headers: Record<string, string>;
    timeoutMs: number;
    method?: 'GET' | 'POST' | 'DELETE';
    body?: string | Uint8Array;
  },
) => Promise<PublicResponse>;

export interface PublicFetchOptions {
  maxBytes: number;
  timeoutMs: number;
  maxRedirects?: number;
  headers?: Record<string, string>;
  /** POST with a body (a search API's JSON request, or a push message's bytes), or DELETE with one (revoking a grant at a provider); GET when left out. A redirect of either is followed only when it keeps the method (307, 308). */
  method?: 'GET' | 'POST' | 'DELETE';
  body?: string | Uint8Array;
  /** Replaced in tests; the default asks the system resolver for every address. */
  resolve?: Resolver;
  /** Replaced in tests; the default opens an https connection to the checked address. */
  request?: Requester;
}

export interface PublicFetchResult {
  buffer: Buffer;
  contentType: string;
  finalUrl: string;
  /** The final answer's headers, lowercased, each as one value. */
  headers?: Record<string, string>;
}

const blocked = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blocked.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const) {
  blocked.addSubnet(network, prefix, 'ipv6');
}

/** False for private, loopback, link-local (which holds the cloud metadata address), carrier-grade NAT, unique-local, multicast, documentation, and reserved addresses, for IPv4 addresses written inside IPv6, and for anything that is not an IP address at all. */
export function isPublicAddress(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, '');
  const family = isIP(bare);
  if (family === 0) return false;
  return !blocked.check(bare, family === 4 ? 'ipv4' : 'ipv6');
}

/** Parses the address and refuses anything but https on the default port, without a user name or password. */
export function parsePublicHttpsUrl(input: string): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new PublicFetchError('The address is not a valid URL.');
  }
  if (url.protocol !== 'https:') {
    throw new PublicFetchError('Only https addresses can be downloaded.');
  }
  if (url.username || url.password) {
    throw new PublicFetchError('Addresses with a user name are not allowed.');
  }
  if (url.port && url.port !== '443') {
    throw new PublicFetchError('Only the standard https port is allowed.');
  }
  if (!url.hostname) {
    throw new PublicFetchError('The address has no host.');
  }
  return url;
}

const systemResolve: Resolver = async (hostname) => {
  const answers = await dnsLookup(hostname, { all: true, verbatim: true });
  return answers.map((answer) => ({
    address: answer.address,
    family: answer.family === 6 ? 6 : 4,
  }));
};

const pinnedRequest: Requester = (
  url,
  address,
  { headers, timeoutMs, method, body },
) =>
  new Promise((resolve, reject) => {
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    const req = https.request(
      {
        protocol: 'https:',
        hostname,
        port: 443,
        path: `${url.pathname}${url.search}`,
        method: method ?? 'GET',
        headers:
          body === undefined
            ? headers
            : { ...headers, 'Content-Length': String(Buffer.byteLength(body)) },
        agent: false,
        timeout: timeoutMs,
        servername: isIP(hostname) ? undefined : hostname,
        // Connect to the address that was checked, never to a fresh DNS answer.
        lookup: (_host, options, callback) => {
          if (options.all) {
            callback(null, [
              { address: address.address, family: address.family },
            ]);
          } else {
            callback(null, address.address, address.family);
          }
        },
      },
      (res) =>
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: res,
          destroy: () => res.destroy(),
        }),
    );
    req.on('timeout', () =>
      req.destroy(new PublicFetchError('The download took too long.')),
    );
    req.on('error', reject);
    req.end(body);
  });

async function resolvePublic(
  hostname: string,
  resolve: Resolver,
): Promise<ResolvedAddress> {
  const bare = hostname.replace(/^\[|\]$/g, '');
  const literal = isIP(bare);
  const addresses: ResolvedAddress[] = literal
    ? [{ address: bare, family: literal === 6 ? 6 : 4 }]
    : await resolve(bare).catch(() => {
        throw new PublicFetchError('The host could not be found.');
      });
  if (addresses.length === 0) {
    throw new PublicFetchError('The host could not be found.');
  }
  if (!addresses.every((entry) => isPublicAddress(entry.address))) {
    throw new PublicFetchError(
      'The address points inside a private network, so it was not fetched.',
    );
  }
  return addresses[0];
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** Headers that carry a credential (a person's token, the platform's key for an index, a cookie). */
const CREDENTIAL_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'x-api-key',
  'x-subscription-token',
  'api-key',
]);

function withoutCredentials(
  headers: Record<string, string>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).filter(
      ([name]) => !CREDENTIAL_HEADERS.has(name.toLowerCase()),
    ),
  );
}

function headerValue(headers: IncomingHttpHeaders, name: string): string {
  const value = headers[name];
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
}

export async function fetchPublicHttps(
  input: string,
  options: PublicFetchOptions,
): Promise<PublicFetchResult> {
  const resolve = options.resolve ?? systemResolve;
  const request = options.request ?? pinnedRequest;
  const maxRedirects = options.maxRedirects ?? 5;
  const deadline = Date.now() + options.timeoutMs;
  let url = parsePublicHttpsUrl(input);
  let headers = options.headers ?? {};

  for (let hop = 0; ; hop++) {
    const address = await resolvePublic(url.hostname, resolve);
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new PublicFetchError('The download took too long.');
    }
    // The deadline covers the wait for the answer to begin as well: a server that accepts the connection and then says nothing is given up on, not waited for.
    let late: NodeJS.Timeout | undefined;
    const asked = request(url, address, {
      headers,
      timeoutMs: remaining,
      ...(options.method === 'POST' || options.method === 'DELETE'
        ? { method: options.method, body: options.body ?? '' }
        : {}),
    });
    const res = await Promise.race([
      asked,
      new Promise<never>((_, reject) => {
        late = setTimeout(() => {
          // An answer that begins after the deadline is closed, not read.
          asked.then(
            (answer) => answer.destroy(),
            () => undefined,
          );
          reject(new PublicFetchError('The download took too long.'));
        }, remaining);
      }),
    ]).finally(() => clearTimeout(late));

    if (REDIRECTS.has(res.status)) {
      res.destroy();
      if (
        (options.method === 'POST' || options.method === 'DELETE') &&
        res.status !== 307 &&
        res.status !== 308
      ) {
        throw new PublicFetchError(
          'The server redirected a request it should have answered.',
        );
      }
      const location = headerValue(res.headers, 'location');
      if (!location) {
        throw new PublicFetchError('The server redirected without an address.');
      }
      if (hop >= maxRedirects) {
        throw new PublicFetchError('The address redirected too many times.');
      }
      const next = parsePublicHttpsUrl(new URL(location, url).toString());
      // A credential goes only to the host it was sent to: a redirect to another host is followed without it.
      if (next.host !== url.host) headers = withoutCredentials(headers);
      url = next;
      continue;
    }

    if (res.status < 200 || res.status >= 300) {
      res.destroy();
      throw new PublicFetchError(
        `The server answered with status ${res.status}.`,
        res.status,
      );
    }

    const declared = Number(headerValue(res.headers, 'content-length'));
    if (Number.isFinite(declared) && declared > options.maxBytes) {
      res.destroy();
      throw new PublicFetchError('The file is larger than the limit.');
    }

    const timer = setTimeout(() => res.destroy(), deadline - Date.now());
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for await (const chunk of res.body) {
        total += chunk.length;
        if (total > options.maxBytes) {
          res.destroy();
          throw new PublicFetchError('The file is larger than the limit.');
        }
        chunks.push(chunk);
      }
    } catch (error) {
      if (error instanceof PublicFetchError) throw error;
      throw new PublicFetchError(
        Date.now() >= deadline
          ? 'The download took too long.'
          : 'The download was interrupted.',
      );
    } finally {
      clearTimeout(timer);
    }
    if (Date.now() >= deadline) {
      throw new PublicFetchError('The download took too long.');
    }

    return {
      buffer: Buffer.concat(chunks),
      contentType: headerValue(res.headers, 'content-type'),
      finalUrl: url.toString(),
      headers: Object.fromEntries(
        Object.keys(res.headers).map((name) => [
          name.toLowerCase(),
          headerValue(res.headers, name),
        ]),
      ),
    };
  }
}
