/**
 * Web push with nothing but Node's own crypto: the message is encrypted to the browser's keys as RFC 8291 says (aes128gcm, RFC 8188), and the request is signed for the push service with VAPID (RFC 8292: an ES256 token naming the push service's origin, valid twelve hours). The server's key pair is VAPID_PUBLIC_KEY (the 65-byte uncompressed point) and VAPID_PRIVATE_KEY (the 32-byte scalar), both base64url, as every web push library writes them; VAPID_SUBJECT is the contact the push services may write to.
 */
import {
  createCipheriv,
  createDecipheriv,
  createECDH,
  createHmac,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  sign,
  verify,
} from 'crypto';
import {
  fetchPublicHttps,
  PublicFetchError,
  type PublicFetchOptions,
} from '../common/access/public-https-fetch';

export const b64url = (data: Buffer | Uint8Array): string =>
  Buffer.from(data).toString('base64url');
export const fromB64url = (text: string): Buffer =>
  Buffer.from(text.replace(/=+$/, ''), 'base64url');

const hmac = (key: Buffer, data: Buffer) =>
  createHmac('sha256', key).update(data).digest();

/** HKDF (RFC 5869) with SHA-256, for outputs of at most 32 bytes. */
function hkdf(salt: Buffer, ikm: Buffer, info: Buffer, length: number): Buffer {
  const prk = hmac(salt, ikm);
  return hmac(prk, Buffer.concat([info, Buffer.from([1])])).subarray(0, length);
}

export interface PushKeys {
  /** The browser's public key, base64url (p256dh). */
  p256dh: string;
  /** The browser's authentication secret, base64url. */
  auth: string;
}

/** Encrypts `payload` for one browser as one aes128gcm record. `salt` and `serverKey` are given only by tests that check a known vector. */
export function encryptPayload(
  payload: Buffer,
  keys: PushKeys,
  fixed: { salt?: Buffer; serverPrivate?: Buffer } = {},
): Buffer {
  const userPublic = fromB64url(keys.p256dh);
  const authSecret = fromB64url(keys.auth);
  if (userPublic.length !== 65 || userPublic[0] !== 4)
    throw new Error('The browser key is not a P-256 public key.');
  if (authSecret.length !== 16)
    throw new Error('The browser authentication secret is not 16 bytes.');
  const server = createECDH('prime256v1');
  if (fixed.serverPrivate) server.setPrivateKey(fixed.serverPrivate);
  else server.generateKeys();
  const serverPublic = server.getPublicKey();
  const shared = server.computeSecret(userPublic);
  const ikm = hkdf(
    authSecret,
    shared,
    Buffer.concat([Buffer.from('WebPush: info\0'), userPublic, serverPublic]),
    32,
  );
  const salt = fixed.salt ?? randomBytes(16);
  const key = hkdf(salt, ikm, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(salt, ikm, Buffer.from('Content-Encoding: nonce\0'), 12);
  const cipher = createCipheriv('aes-128-gcm', key, nonce);
  const body = Buffer.concat([
    cipher.update(Buffer.concat([payload, Buffer.from([2])])),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header.writeUInt8(65, 20);
  return Buffer.concat([header, serverPublic, body]);
}

/** The browser's side, for tests: decrypts what encryptPayload made, given the browser's private key. */
export function decryptPayload(
  message: Buffer,
  userPrivate: Buffer,
  authSecret: Buffer,
): Buffer {
  const salt = message.subarray(0, 16);
  const idLength = message.readUInt8(20);
  const serverPublic = message.subarray(21, 21 + idLength);
  const body = message.subarray(21 + idLength);
  const user = createECDH('prime256v1');
  user.setPrivateKey(userPrivate);
  const shared = user.computeSecret(serverPublic);
  const ikm = hkdf(
    authSecret,
    shared,
    Buffer.concat([
      Buffer.from('WebPush: info\0'),
      user.getPublicKey(),
      serverPublic,
    ]),
    32,
  );
  const key = hkdf(salt, ikm, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(salt, ikm, Buffer.from('Content-Encoding: nonce\0'), 12);
  const decipher = createDecipheriv('aes-128-gcm', key, nonce);
  decipher.setAuthTag(body.subarray(body.length - 16));
  const plain = Buffer.concat([
    decipher.update(body.subarray(0, body.length - 16)),
    decipher.final(),
  ]);
  const end = plain.lastIndexOf(2);
  return plain.subarray(0, end < 0 ? plain.length : end);
}

export interface VapidKeys {
  publicKey: string;
  privateKey: string;
  subject: string;
}

/** The VAPID key pair from the environment, or null when it is missing or not a P-256 pair (push is then off). */
export function vapidFromEnvironment(
  env: Record<string, string | undefined> = process.env,
): VapidKeys | null {
  const publicKey = (env.VAPID_PUBLIC_KEY ?? '').trim();
  const privateKey = (env.VAPID_PRIVATE_KEY ?? '').trim();
  const subject = (env.VAPID_SUBJECT ?? '').trim() || 'mailto:contact@axya.org';
  if (!publicKey || !privateKey) return null;
  try {
    const ecdh = createECDH('prime256v1');
    ecdh.setPrivateKey(fromB64url(privateKey));
    if (!ecdh.getPublicKey().equals(fromB64url(publicKey))) return null;
  } catch {
    return null;
  }
  return { publicKey, privateKey, subject };
}

function privateKeyObject(keys: VapidKeys) {
  const point = fromB64url(keys.publicKey);
  return createPrivateKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      d: keys.privateKey.replace(/=+$/, ''),
      x: b64url(point.subarray(1, 33)),
      y: b64url(point.subarray(33, 65)),
    },
    format: 'jwk',
  });
}

/** The Authorization header for one push service: `vapid t=<ES256 token>, k=<public key>`. */
export function vapidAuthorization(
  endpoint: string,
  keys: VapidKeys,
  now = Date.now(),
): string {
  const audience = new URL(endpoint).origin;
  const header = b64url(
    Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })),
  );
  const claims = b64url(
    Buffer.from(
      JSON.stringify({
        aud: audience,
        exp: Math.floor(now / 1000) + 12 * 3600,
        sub: keys.subject,
      }),
    ),
  );
  const signature = sign('sha256', Buffer.from(`${header}.${claims}`), {
    key: privateKeyObject(keys),
    dsaEncoding: 'ieee-p1363',
  });
  return `vapid t=${header}.${claims}.${b64url(signature)}, k=${keys.publicKey}`;
}

/** Checks a VAPID token against a public key, as a push service does; for tests. */
export function verifyVapidToken(token: string, publicKey: string): boolean {
  const [header, claims, signature] = token.split('.');
  const point = fromB64url(publicKey);
  const key = createPublicKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: b64url(point.subarray(1, 33)),
      y: b64url(point.subarray(33, 65)),
    },
    format: 'jwk',
  });
  return verify(
    'sha256',
    Buffer.from(`${header}.${claims}`),
    { key, dsaEncoding: 'ieee-p1363' },
    fromB64url(signature),
  );
}

/** Push service addresses are https on a public host; anything else is refused when a browser registers it. This reads only how the address is written; what its name resolves to is checked when a push is sent (`guardedPushFetch`). */
export function acceptableEndpoint(endpoint: unknown): endpoint is string {
  if (typeof endpoint !== 'string' || endpoint.length > 1000) return false;
  try {
    const url = new URL(endpoint);
    if (url.protocol !== 'https:') return false;
    const host = url.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      /^[\d.]+$/.test(host) ||
      host.includes(':')
    )
      return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * How a push leaves the server: through the guarded fetch (common/access/public-https-fetch.ts), because a push service's address is whatever a browser registered. The name is resolved when the push is sent and every address must be public, the connection goes to the address that was checked, only the standard https port is used, and no redirect is followed; `acceptableEndpoint` only looks at how the name is written. A refusal is thrown, which `sendPush` counts as a failed try. `options` replaces the resolver and the connection in tests.
 */
export function guardedPushFetch(
  options: Pick<PublicFetchOptions, 'resolve' | 'request'> = {},
): typeof fetch {
  return async (input, init) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => {
      headers[name] = value;
    });
    try {
      await fetchPublicHttps(
        typeof input === 'string' || input instanceof URL
          ? input.toString()
          : input.url,
        {
          ...options,
          method: 'POST',
          body: init?.body as Uint8Array,
          headers,
          maxBytes: 64 * 1024,
          timeoutMs: 10_000,
          maxRedirects: 0,
        },
      );
      return new Response(null, { status: 201 });
    } catch (error) {
      // A push service's own answer (404 and 410 for a subscription that is gone, 429, 5xx) is read by its status.
      if (error instanceof PublicFetchError && error.status)
        return new Response(null, { status: error.status });
      throw error;
    }
  };
}

export type PushOutcome = 'sent' | 'gone' | 'retry' | 'failed';

export interface PushRequest {
  endpoint: string;
  keys: PushKeys;
  payload: Record<string, unknown>;
  /** Seconds the push service may hold it for a browser that is offline. */
  ttl: number;
  /** Replaces an undelivered earlier message with the same topic (a grouped row). */
  topic?: string;
}

/** Sends one push message. 404 and 410 mean the browser's subscription is gone; 429 and 5xx are worth another try; anything else failed. Never throws. */
export async function sendPush(
  request: PushRequest,
  keys: VapidKeys,
  fetcher: typeof fetch = fetch,
): Promise<PushOutcome> {
  try {
    const body = encryptPayload(
      Buffer.from(JSON.stringify(request.payload)),
      request.keys,
    );
    const response = await fetcher(request.endpoint, {
      method: 'POST',
      headers: {
        Authorization: vapidAuthorization(request.endpoint, keys),
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: String(Math.max(0, Math.floor(request.ttl))),
        Urgency: 'normal',
        ...(request.topic
          ? { Topic: request.topic.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) }
          : {}),
      },
      body: new Uint8Array(body),
      signal: AbortSignal.timeout(10_000),
      redirect: 'error',
    });
    if (response.status >= 200 && response.status < 300) return 'sent';
    if (response.status === 404 || response.status === 410) return 'gone';
    if (response.status === 429 || response.status >= 500) return 'retry';
    return 'failed';
  } catch {
    return 'retry';
  }
}
