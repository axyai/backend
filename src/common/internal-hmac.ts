import { createHash, createHmac } from 'crypto';

/**
 * Produce HMAC auth headers for internal service-to-service calls (the Python service's src/middleware/api_key_auth.py checks them).
 *
 * Protocol:
 *   body_sha256 = hex SHA-256 of the exact bytes sent as the body ("" for none)
 *   message = "{timestamp}.{METHOD}.{path}.{body_sha256}"
 *   signature = HMAC-SHA256(secret, message)
 *
 * The body is part of what is signed, so a signature seen in transit cannot carry another body within its few minutes. Pass the same bytes the request sends: a JSON body as the string sent (`signedJson`), a multipart body as its buffer. The secret itself is never transmitted.
 */
export function signInternalRequest(
  secret: string,
  method: string,
  path: string,
  body: Buffer | string,
): Record<string, string> {
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const bodySha256 = createHash('sha256').update(body).digest('hex');
  const message = `${timestamp}.${method}.${path}.${bodySha256}`;
  const signature = createHmac('sha256', secret).update(message).digest('hex');

  return {
    'X-Internal-Timestamp': timestamp,
    'X-Internal-Body-SHA256': bodySha256,
    'X-Internal-Signature': signature,
  };
}

/** A JSON body as the exact string sent, with its content type and the signature over it, for a POST to the Python service. */
export function signedJson(
  secret: string,
  path: string,
  value: unknown,
): { data: string; headers: Record<string, string> } {
  const data = JSON.stringify(value);
  return {
    data,
    headers: {
      'Content-Type': 'application/json',
      ...signInternalRequest(secret, 'POST', path, data),
    },
  };
}
