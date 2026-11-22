/**
 * Where the server may send a person's requests for the OpenAI-compatible provider. The person types the base URL, and the server then makes requests to it, so without these checks anyone could make the server call its own internal network (server-side request forgery): the cloud metadata service, the database, other services on the private network. Ported from TeXeR.
 *
 * - The URL must be https, with no user name or password in it. Outside production only, plain http is allowed to `localhost`, `127.0.0.1`, and `[::1]`, for a local model (Ollama, LM Studio).
 * - The host must resolve to public addresses only: private, loopback, link-local (which holds the metadata service), carrier-grade NAT, unique-local, NAT64, 6to4, multicast, documentation, and reserved ranges are refused. The addresses are checked again at connect time by `guardedFetch`, every time, so a name that resolves to a public address when it is checked and to a private one later (DNS rebinding) is still refused.
 * - Which addresses are public is decided by `isPublicAddress` in common/access/public-https-fetch.ts, the same rule the paper downloads use, so the two cannot drift apart. It is stricter than TeXeR's own list for NAT64 and 6to4 (it refuses those prefixes whole); the one range it lets through that TeXeR refused, IPv4-compatible IPv6 (::a.b.c.d), is refused here as well.
 */
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { Readable } from 'node:stream';
import { isPublicAddress } from '../common/access/public-https-fetch';

const LOCAL_NAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** A connection that sends nothing for this long is dropped: the provider SDKs also time out, but this covers a stream that stalls after its headers. */
const IDLE_TIMEOUT_MS = 120_000;

export type UrlCheck =
  { ok: true; url: string; local: boolean } | { ok: false; reason: string };

/** The URL as typed, checked for shape. `production` decides whether the local exception applies. Does not resolve the name; see `checkResolved`. */
export function checkBaseUrl(raw: unknown, production: boolean): UrlCheck {
  if (typeof raw !== 'string' || !raw.trim())
    return {
      ok: false,
      reason: 'Enter the base URL of the API, such as https://example.com/v1.',
    };
  if (raw.length > 300) return { ok: false, reason: 'That URL is too long.' };
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return {
      ok: false,
      reason: 'That is not a URL. It looks like https://example.com/v1.',
    };
  }
  if (url.username || url.password)
    return {
      ok: false,
      reason:
        'Leave the user name and password out of the URL: the key goes in its own field.',
    };
  if (url.search || url.hash)
    return {
      ok: false,
      reason: 'Leave the query and fragment out of the base URL.',
    };
  const host = url.hostname.toLowerCase();
  const local = LOCAL_NAMES.has(host);
  if (local && production)
    return {
      ok: false,
      reason:
        'A model on this machine cannot be reached from the server. Use a public https address.',
    };
  if (
    url.protocol !== 'https:' &&
    !(url.protocol === 'http:' && local && !production)
  ) {
    return {
      ok: false,
      reason: production
        ? 'The base URL must start with https://.'
        : 'The base URL must start with https://, or http:// for localhost while developing.',
    };
  }
  if (!local) {
    const literal = host.replace(/^\[|\]$/g, '');
    if (isIP(literal) && blockedAddress(literal))
      return {
        ok: false,
        reason:
          'That address is on a private or reserved network, which the server does not call.',
      };
    if (
      host.endsWith('.internal') ||
      host.endsWith('.local') ||
      host.endsWith('.localhost') ||
      !host.includes('.')
    )
      return {
        ok: false,
        reason:
          'That host name is on a private network, which the server does not call.',
      };
  }
  const clean = `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`;
  return { ok: true, url: clean, local };
}

/** IPv4-compatible IPv6 (::a.b.c.d), deprecated and never a real provider, which the shared rule does not cover. */
const IPV4_COMPATIBLE = new BlockList();
IPV4_COMPATIBLE.addSubnet('::', 96, 'ipv6');

/** Whether the server must not connect to this address. Anything that is not an IP address is refused too. */
export function blockedAddress(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, '').split('%')[0];
  if (!isPublicAddress(bare)) return true;
  return isIP(bare) === 6 && IPV4_COMPATIBLE.check(bare, 'ipv6');
}

const isLoopback = (a: string) => a === '::1' || a.startsWith('127.');

export type LookupAll = (
  hostname: string,
  options: { all: true },
  callback: (
    err: NodeJS.ErrnoException | null,
    addresses: Array<{ address: string; family: number }>,
  ) => void,
) => void;

const systemLookup: LookupAll = (hostname, options, callback) =>
  dnsLookup(hostname, options, callback);

/** Resolves `host` and refuses it when any of its addresses is blocked. `allowLoopback` is the development exception for localhost. */
export function checkResolved(
  host: string,
  allowLoopback: boolean,
  lookup: LookupAll = systemLookup,
): Promise<{ ok: true; addresses: string[] } | { ok: false; reason: string }> {
  return new Promise((resolve) => {
    lookup(host.replace(/^\[|\]$/g, ''), { all: true }, (err, addresses) => {
      if (err || !addresses?.length)
        return resolve({
          ok: false,
          reason: 'That host name could not be found.',
        });
      const bad = addresses.find(
        (a) =>
          blockedAddress(a.address) &&
          !(allowLoopback && isLoopback(a.address)),
      );
      if (bad)
        return resolve({
          ok: false,
          reason:
            'That host resolves to a private or reserved network address, which the server does not call.',
        });
      resolve({ ok: true, addresses: addresses.map((a) => a.address) });
    });
  });
}

/** A `lookup` for sockets that refuses blocked addresses at connect time. `lookup` is replaced in tests. */
export function guardedLookup(
  allowLoopback: boolean,
  lookup: LookupAll = systemLookup,
): LookupFunction {
  return (
    hostname: string,
    options: { all?: boolean },
    callback: (
      err: NodeJS.ErrnoException | null,
      address: string | LookupAddress[],
      family?: number,
    ) => void,
  ) => {
    lookup(hostname, { all: true }, (err, addresses) => {
      if (err) return callback(err, '', 0);
      const allowed = addresses.filter(
        (a) =>
          !blockedAddress(a.address) ||
          (allowLoopback && isLoopback(a.address)),
      );
      if (!allowed.length || allowed.length !== addresses.length) {
        return callback(
          Object.assign(
            new Error('Refused to connect to a private or reserved address.'),
            { code: 'EADDRBLOCKED' },
          ),
          '',
          0,
        );
      }
      if (options?.all) return callback(null, allowed);
      callback(null, allowed[0].address, allowed[0].family);
    });
  };
}

/**
 * A fetch (enough of one for the provider SDKs) whose connections are checked at connect time: every address the name resolves to must pass `blockedAddress` (loopback too, unless `allowLoopback`). Redirects are returned as they are, never followed, so a public host cannot bounce the request inward. A connection idle for two minutes is dropped.
 */
export function guardedFetch(
  allowLoopback: boolean,
  lookup: LookupAll = systemLookup,
): typeof fetch {
  const connectLookup = guardedLookup(allowLoopback, lookup);
  return (input: string | URL | Request, init: RequestInit = {}) =>
    new Promise<Response>((resolve, reject) => {
      const url = new URL(
        typeof input === 'string' || input instanceof URL
          ? input.toString()
          : input.url,
      );
      const headers: Record<string, string> = {};
      new Headers(
        init.headers ?? (input instanceof Request ? input.headers : undefined),
      ).forEach((value, name) => (headers[name] = value));
      const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
      const req = send(url, {
        method: init.method ?? 'GET',
        headers,
        lookup: connectLookup,
      });
      req.setTimeout(IDLE_TIMEOUT_MS, () =>
        req.destroy(
          Object.assign(new Error('The provider stopped answering.'), {
            name: 'TimeoutError',
          }),
        ),
      );
      const signal = init.signal;
      const onAbort = () =>
        req.destroy(
          Object.assign(new Error('The request was aborted.'), {
            name: 'AbortError',
          }),
        );
      if (signal?.aborted) {
        onAbort();
        reject(
          Object.assign(new Error('The request was aborted.'), {
            name: 'AbortError',
          }),
        );
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      req.on('error', (err) => {
        signal?.removeEventListener('abort', onAbort);
        reject(err);
      });
      req.on('response', (res) => {
        const out = new Headers();
        for (const [name, value] of Object.entries(res.headers))
          if (value !== undefined)
            out.set(
              name,
              Array.isArray(value) ? value.join(', ') : String(value),
            );
        const empty =
          res.statusCode === 204 ||
          res.statusCode === 304 ||
          (init.method ?? 'GET') === 'HEAD';
        res.on('close', () => signal?.removeEventListener('abort', onAbort));
        resolve(
          new Response(empty ? null : (Readable.toWeb(res) as ReadableStream), {
            status: res.statusCode ?? 502,
            statusText: res.statusMessage,
            headers: out,
          }),
        );
      });
      const body = init.body;
      if (body == null) req.end();
      else if (typeof body === 'string' || body instanceof Uint8Array)
        req.end(body);
      else if (body instanceof ArrayBuffer) req.end(Buffer.from(body));
      else {
        req.destroy();
        reject(new Error('Unsupported request body for a guarded request.'));
      }
    });
}
