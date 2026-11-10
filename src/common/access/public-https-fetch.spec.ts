import {
  fetchPublicHttps,
  isPublicAddress,
  PublicFetchError,
  type PublicResponse,
  type Requester,
  type ResolvedAddress,
  type Resolver,
} from './public-https-fetch';

const PUBLIC = '93.184.216.34';

function response(
  status: number,
  headers: Record<string, string> = {},
  chunks: Buffer[] = [],
): PublicResponse {
  return {
    status,
    headers,
    body: (async function* () {
      await Promise.resolve();
      yield* chunks;
    })(),
    destroy: jest.fn(),
  };
}

/** A resolver from a table of host names to addresses. */
function resolverFor(table: Record<string, string[]>): Resolver {
  return (hostname) =>
    Promise.resolve(
      (table[hostname] ?? []).map((address): ResolvedAddress => ({
        address,
        family: address.includes(':') ? 6 : 4,
      })),
    );
}

describe('isPublicAddress', () => {
  it.each([
    '10.0.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.5.4',
    '192.168.1.1',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '::1',
    '::',
    'fe80::1',
    'fc00::1',
    'fd00:ec2::254',
    '::ffff:127.0.0.1',
    '::ffff:10.0.0.1',
    '64:ff9b::a00:1',
    'not-an-address',
  ])('refuses %s', (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });

  it.each([PUBLIC, '1.1.1.1', '2606:4700:4700::1111'])(
    'allows %s',
    (address) => {
      expect(isPublicAddress(address)).toBe(true);
    },
  );
});

describe('fetchPublicHttps', () => {
  const options = { maxBytes: 1000, timeoutMs: 5000 };

  it('downloads from a public https address, connecting to the address it checked', async () => {
    const request = jest.fn<ReturnType<Requester>, Parameters<Requester>>(() =>
      Promise.resolve(
        response(200, { 'content-type': 'application/pdf' }, [
          Buffer.from('%PDF-1.7'),
        ]),
      ),
    );
    const result = await fetchPublicHttps('https://papers.example/a.pdf', {
      ...options,
      resolve: resolverFor({ 'papers.example': [PUBLIC] }),
      request,
    });
    expect(result.buffer.toString()).toBe('%PDF-1.7');
    expect(request.mock.calls[0][1]).toEqual({ address: PUBLIC, family: 4 });
  });

  it('refuses plain http, other ports, and user names before connecting', async () => {
    const request = jest.fn();
    for (const url of [
      'http://papers.example/a.pdf',
      'https://papers.example:8443/a.pdf',
      'https://user:pass@papers.example/a.pdf',
      'file:///etc/passwd',
    ]) {
      await expect(
        fetchPublicHttps(url, { ...options, request }),
      ).rejects.toBeInstanceOf(PublicFetchError);
    }
    expect(request).not.toHaveBeenCalled();
  });

  it('refuses a host that resolves to a private address, even when another of its addresses is public', async () => {
    const request = jest.fn();
    for (const addresses of [['10.0.0.5'], [PUBLIC, '169.254.169.254']]) {
      await expect(
        fetchPublicHttps('https://papers.example/a.pdf', {
          ...options,
          resolve: resolverFor({ 'papers.example': addresses }),
          request,
        }),
      ).rejects.toThrow('private network');
    }
    await expect(
      fetchPublicHttps('https://[::1]/a.pdf', { ...options, request }),
    ).rejects.toThrow('private network');
    await expect(
      fetchPublicHttps('https://127.0.0.1/a.pdf', { ...options, request }),
    ).rejects.toThrow('private network');
    expect(request).not.toHaveBeenCalled();
  });

  it('checks every redirect hop and refuses one that leads to a private address', async () => {
    const request = jest
      .fn<ReturnType<Requester>, Parameters<Requester>>()
      .mockResolvedValueOnce(
        response(302, {
          location: 'https://internal.example/latest/meta-data',
        }),
      );
    await expect(
      fetchPublicHttps('https://papers.example/a.pdf', {
        ...options,
        resolve: resolverFor({
          'papers.example': [PUBLIC],
          'internal.example': ['169.254.169.254'],
        }),
        request,
      }),
    ).rejects.toThrow('private network');
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('refuses a redirect to plain http', async () => {
    const request = jest
      .fn<ReturnType<Requester>, Parameters<Requester>>()
      .mockResolvedValueOnce(
        response(301, { location: 'http://papers.example/a.pdf' }),
      );
    await expect(
      fetchPublicHttps('https://papers.example/a.pdf', {
        ...options,
        resolve: resolverFor({ 'papers.example': [PUBLIC] }),
        request,
      }),
    ).rejects.toThrow('Only https');
  });

  it('follows at most five redirects', async () => {
    const request = jest.fn<ReturnType<Requester>, Parameters<Requester>>(() =>
      Promise.resolve(response(302, { location: '/again' })),
    );
    await expect(
      fetchPublicHttps('https://papers.example/a.pdf', {
        ...options,
        resolve: resolverFor({ 'papers.example': [PUBLIC] }),
        request,
      }),
    ).rejects.toThrow('too many times');
    expect(request).toHaveBeenCalledTimes(6);
  });

  it('stops a body that grows past the size limit, declared or not', async () => {
    const resolve = resolverFor({ 'papers.example': [PUBLIC] });
    await expect(
      fetchPublicHttps('https://papers.example/a.pdf', {
        ...options,
        resolve,
        request: () =>
          Promise.resolve(response(200, { 'content-length': '5000' })),
      }),
    ).rejects.toThrow('larger than the limit');
    await expect(
      fetchPublicHttps('https://papers.example/a.pdf', {
        ...options,
        resolve,
        request: () =>
          Promise.resolve(
            response(200, {}, [Buffer.alloc(600), Buffer.alloc(600)]),
          ),
      }),
    ).rejects.toThrow('larger than the limit');
  });
});

describe('what a redirect carries, and how long a server may take to begin answering', () => {
  const resolve = resolverFor({
    'api.example.org': [PUBLIC],
    'files.example.org': [PUBLIC],
    'elsewhere.example.net': [PUBLIC],
  });

  it('does not hand a credential to another host: a token or a key sent with the request stays with the host it was sent to, as every browser and HTTP client does', async () => {
    const seen: { host: string; headers: Record<string, string> }[] = [];
    const request: Requester = (url, _address, options) => {
      seen.push({ host: url.hostname, headers: options.headers });
      if (url.hostname === 'api.example.org' && url.pathname === '/file')
        return Promise.resolve(
          response(302, { location: 'https://elsewhere.example.net/blob' }),
        );
      if (url.hostname === 'api.example.org' && url.pathname === '/moved')
        return Promise.resolve(
          response(302, { location: 'https://api.example.org/file2' }),
        );
      return Promise.resolve(response(200, {}, [Buffer.from('ok')]));
    };
    const headers = {
      Authorization: 'Bearer person-token',
      'x-api-key': 'platform-key',
      Cookie: 'a=b',
      Accept: 'application/json',
      'User-Agent': 'Axya/1.0',
    };
    await fetchPublicHttps('https://api.example.org/file', {
      maxBytes: 100,
      timeoutMs: 1_000,
      headers,
      resolve,
      request,
    });
    expect(seen[0]).toMatchObject({ host: 'api.example.org', headers });
    expect(seen[1].host).toBe('elsewhere.example.net');
    expect(seen[1].headers).toEqual({
      Accept: 'application/json',
      'User-Agent': 'Axya/1.0',
    });
    // The same host keeps them.
    seen.length = 0;
    await fetchPublicHttps('https://api.example.org/moved', {
      maxBytes: 100,
      timeoutMs: 1_000,
      headers,
      resolve,
      request,
    });
    expect(seen[1]).toMatchObject({ host: 'api.example.org', headers });
  });

  it('gives up at the deadline on a server that accepts the connection and never begins to answer', async () => {
    const never: Requester = () => new Promise(() => undefined);
    const started = Date.now();
    await expect(
      fetchPublicHttps('https://api.example.org/slow', {
        maxBytes: 100,
        timeoutMs: 150,
        resolve,
        request: never,
      }),
    ).rejects.toThrow('The download took too long.');
    expect(Date.now() - started).toBeLessThan(1_500);
  });
});

