import { createECDH } from 'crypto';
import {
  acceptableEndpoint,
  guardedPushFetch,
  b64url,
  decryptPayload,
  encryptPayload,
  fromB64url,
  sendPush,
  vapidAuthorization,
  vapidFromEnvironment,
  verifyVapidToken,
} from './web-push';

/** RFC 8291, Appendix A: the worked example every web push implementation checks itself against. */
const RFC = {
  plaintext: 'When I grow up, I want to be a watermelon',
  serverPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  serverPublic:
    'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
  userPrivate: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',
  userPublic:
    'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  body: 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
};

function keyPair() {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    publicKey: b64url(ecdh.getPublicKey()),
    privateKey: b64url(ecdh.getPrivateKey()),
  };
}

describe('web push encryption (RFC 8291)', () => {
  it('produces the RFC 8291 example byte for byte', () => {
    const out = encryptPayload(
      Buffer.from(RFC.plaintext),
      { p256dh: RFC.userPublic, auth: RFC.auth },
      {
        salt: fromB64url(RFC.salt),
        serverPrivate: fromB64url(RFC.serverPrivate),
      },
    );
    expect(b64url(out)).toBe(RFC.body);
  });

  it('decrypts with the browser keys, and a fresh message differs each time', () => {
    const browser = createECDH('prime256v1');
    browser.generateKeys();
    const auth = Buffer.alloc(16, 7);
    const keys = { p256dh: b64url(browser.getPublicKey()), auth: b64url(auth) };
    const payload = Buffer.from(
      JSON.stringify({ title: 'Gauss mentioned you' }),
    );
    const a = encryptPayload(payload, keys);
    const b = encryptPayload(payload, keys);
    expect(a.equals(b)).toBe(false);
    expect(decryptPayload(a, browser.getPrivateKey(), auth).toString()).toBe(
      payload.toString(),
    );
  });

  it('refuses keys that are not a P-256 point and a 16-byte secret', () => {
    expect(() =>
      encryptPayload(Buffer.from('x'), {
        p256dh: b64url(Buffer.alloc(10)),
        auth: RFC.auth,
      }),
    ).toThrow();
    expect(() =>
      encryptPayload(Buffer.from('x'), {
        p256dh: RFC.userPublic,
        auth: b64url(Buffer.alloc(8)),
      }),
    ).toThrow();
  });
});

describe('VAPID (RFC 8292)', () => {
  it('signs a token for the push service origin that verifies with the public key', () => {
    const pair = keyPair();
    const keys = { ...pair, subject: 'mailto:hi@axya.org' };
    const header = vapidAuthorization(
      'https://fcm.googleapis.com/fcm/send/abc',
      keys,
      Date.UTC(2026, 10, 12),
    );
    const token = /t=([^,]+)/.exec(header)![1];
    expect(header).toContain(`k=${pair.publicKey}`);
    expect(verifyVapidToken(token, pair.publicKey)).toBe(true);
    expect(verifyVapidToken(token, keyPair().publicKey)).toBe(false);
    const claims = JSON.parse(fromB64url(token.split('.')[1]).toString()) as {
      aud: string;
      exp: number;
      sub: string;
    };
    expect(claims.aud).toBe('https://fcm.googleapis.com');
    expect(claims.sub).toBe('mailto:hi@axya.org');
    expect(claims.exp).toBe(Date.UTC(2026, 10, 12) / 1000 + 12 * 3600);
  });

  it('signs with the RFC example key and verifies against its public key', () => {
    const keys = {
      publicKey: RFC.serverPublic,
      privateKey: RFC.serverPrivate,
      subject: 'mailto:hi@axya.org',
    };
    const token = /t=([^,]+)/.exec(
      vapidAuthorization(
        'https://updates.push.services.mozilla.com/wpush/v2/x',
        keys,
      ),
    )![1];
    expect(verifyVapidToken(token, RFC.serverPublic)).toBe(true);
  });

  it('reads the key pair from the environment only when it is a matching pair', () => {
    const pair = keyPair();
    expect(
      vapidFromEnvironment({
        VAPID_PUBLIC_KEY: pair.publicKey,
        VAPID_PRIVATE_KEY: pair.privateKey,
      }),
    ).toMatchObject({ publicKey: pair.publicKey });
    expect(
      vapidFromEnvironment({
        VAPID_PUBLIC_KEY: keyPair().publicKey,
        VAPID_PRIVATE_KEY: pair.privateKey,
      }),
    ).toBeNull();
    expect(vapidFromEnvironment({})).toBeNull();
  });
});

describe('sending', () => {
  const pair = keyPair();
  const keys = { ...pair, subject: 'mailto:hi@axya.org' };
  const browser = createECDH('prime256v1');
  browser.generateKeys();
  const request = {
    endpoint: 'https://push.example.com/abc',
    keys: {
      p256dh: b64url(browser.getPublicKey()),
      auth: b64url(Buffer.alloc(16, 1)),
    },
    payload: { title: 'x' },
    ttl: 3600,
    topic: 'chat.message:1234',
  };

  it('posts an encrypted, signed message with its expiry and topic', async () => {
    const fetcher = jest.fn().mockResolvedValue({ status: 201 });
    await expect(
      sendPush(request, keys, fetcher as unknown as typeof fetch),
    ).resolves.toBe('sent');
    const [url, init] = fetcher.mock.calls[0] as [
      string,
      RequestInit & { headers: Record<string, string> },
    ];
    expect(url).toBe(request.endpoint);
    expect(init.headers.TTL).toBe('3600');
    expect(init.headers['Content-Encoding']).toBe('aes128gcm');
    expect(init.headers.Topic).toBe('chatmessage1234');
    expect(init.headers.Authorization).toMatch(/^vapid t=.+, k=/);
    const plain = decryptPayload(
      Buffer.from(init.body as Uint8Array),
      browser.getPrivateKey(),
      Buffer.alloc(16, 1),
    );
    expect(JSON.parse(plain.toString())).toEqual({ title: 'x' });
  });

  it('tells a gone subscription from one worth retrying', async () => {
    const at = (status: number) =>
      sendPush(request, keys, jest.fn().mockResolvedValue({ status }));
    await expect(at(410)).resolves.toBe('gone');
    await expect(at(404)).resolves.toBe('gone');
    await expect(at(429)).resolves.toBe('retry');
    await expect(at(503)).resolves.toBe('retry');
    await expect(at(400)).resolves.toBe('failed');
    await expect(
      sendPush(
        request,
        keys,
        jest
          .fn()
          .mockRejectedValue(new Error('offline')) as unknown as typeof fetch,
      ),
    ).resolves.toBe('retry');
  });

  it('accepts only https push service addresses on public hosts', () => {
    expect(acceptableEndpoint('https://fcm.googleapis.com/fcm/send/x')).toBe(
      true,
    );
    expect(acceptableEndpoint('http://fcm.googleapis.com/x')).toBe(false);
    expect(acceptableEndpoint('https://localhost/x')).toBe(false);
    expect(acceptableEndpoint('https://10.0.0.1/x')).toBe(false);
    expect(acceptableEndpoint('https://[::1]/x')).toBe(false);
    expect(acceptableEndpoint('not a url')).toBe(false);
  });
});

describe('where a push is sent', () => {
  const keys = vapidFromEnvironment({
    VAPID_PUBLIC_KEY: RFC.serverPublic,
    VAPID_PRIVATE_KEY: RFC.serverPrivate,
    VAPID_SUBJECT: 'mailto:push@example.org',
  } as NodeJS.ProcessEnv)!;
  const request = (endpoint: string) => ({
    endpoint,
    keys: { p256dh: RFC.userPublic, auth: RFC.auth },
    payload: { title: 'x' },
    ttl: 60,
  });

  it('never connects to an address inside the network, whatever name a browser registered: the name is resolved and checked when the push is sent', async () => {
    // The name passes the check made when it was registered (https, not an address, not a local name); what it resolves to decides.
    const endpoint = 'https://push.attacker.example/send/abc';
    expect(acceptableEndpoint(endpoint)).toBe(true);
    for (const address of ['10.0.0.5', '169.254.169.254', '127.0.0.1', '::1']) {
      const connect = jest.fn();
      const outcome = await sendPush(
        request(endpoint),
        keys,
        guardedPushFetch({
          resolve: () =>
            Promise.resolve([
              { address, family: address.includes(':') ? 6 : 4 },
            ]),
          request: connect,
        }),
      );
      expect(connect).not.toHaveBeenCalled();
      expect(outcome).toBe('retry');
    }
  });

  it('sends to a public push service as before, on the standard port only, and reads its status', async () => {
    const sent: { url: string; method?: string; body?: unknown }[] = [];
    const fetcher = (status: number) =>
      guardedPushFetch({
        resolve: () => Promise.resolve([{ address: '142.250.1.1', family: 4 }]),
        request: (url, _address, options) => {
          sent.push({
            url: url.toString(),
            method: options.method,
            body: options.body,
          });
          return Promise.resolve({
            status,
            headers: {},
            body: (async function* () {})(),
            destroy: () => undefined,
          });
        },
      });
    expect(
      await sendPush(
        request('https://fcm.googleapis.com/fcm/send/x'),
        keys,
        fetcher(201),
      ),
    ).toBe('sent');
    expect(sent[0]).toMatchObject({
      url: 'https://fcm.googleapis.com/fcm/send/x',
      method: 'POST',
    });
    expect(sent[0].body).toBeInstanceOf(Uint8Array);
    expect(
      await sendPush(
        request('https://fcm.googleapis.com/fcm/send/x'),
        keys,
        fetcher(410),
      ),
    ).toBe('gone');
    expect(
      await sendPush(
        request('https://push.example.org:8443/x'),
        keys,
        fetcher(201),
      ),
    ).toBe('retry');
  });
});

