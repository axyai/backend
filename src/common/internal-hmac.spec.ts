import { signInternalRequest, signedJson } from './internal-hmac';

describe('signing a request to the Python service', () => {
  afterEach(() => jest.useRealTimers());

  it('signs the time, the method, the path, and the hash of the body, as the service checks them (a vector its tests share)', () => {
    jest.useFakeTimers({ now: 1_700_000_000_000 });
    const body = '{"url":"https://bucket.example/a.pdf","first":1,"last":2}';
    expect(
      signInternalRequest(
        'shared-test-secret',
        'POST',
        '/api/v1/documents/pages',
        body,
      ),
    ).toEqual({
      'X-Internal-Timestamp': '1700000000',
      'X-Internal-Body-SHA256':
        '328ab318dfac470ed4a79af0dd3f8afda1495e703bff327cfa7f6ef6c01fea35',
      'X-Internal-Signature':
        'd3b4f5a22ff27f81ebdf4ab063e489e55021a22f184f2dbf11187b17ccc29399',
    });
  });

  it('gives another body another signature, so a signature seen in transit cannot carry a different body', () => {
    jest.useFakeTimers({ now: 1_700_000_000_000 });
    const a = signInternalRequest('k', 'POST', '/p', '{"last":1}');
    const b = signInternalRequest('k', 'POST', '/p', '{"last":500}');
    expect(a['X-Internal-Signature']).not.toBe(b['X-Internal-Signature']);
    expect(
      signInternalRequest('k', 'POST', '/p', Buffer.from('{"last":1}')),
    ).toEqual(a);
  });

  it('sends a JSON body as the string it signed', () => {
    const signed = signedJson('k', '/p', { url: 'u', first: 1 });
    expect(signed.data).toBe('{"url":"u","first":1}');
    expect(signed.headers['Content-Type']).toBe('application/json');
    expect(signed.headers['X-Internal-Signature']).toMatch(/^[0-9a-f]{64}$/);
  });
});
