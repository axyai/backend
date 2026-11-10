/**
 * Decides whether a message may leave the server. Kept as one pure function so the rule is tested on its own: production and development send through the provider when it has a key; tests, and a machine with no NODE_ENV, never send, because sign-in codes and invitations triggered by tests would otherwise reach real inboxes. Addresses on reserved domains (seeded and test accounts) are never mailed anywhere.
 */

export type MailDelivery =
  /** Hand the message to the provider. */
  | 'send'
  /** Write the message to the log instead of sending it (tests, or a reserved address or no key outside production). */
  | 'log'
  /** Do not send and do not log the body: production cannot deliver this message. */
  | 'drop';

export interface MailEnvironment {
  nodeEnv: string | undefined;
  hasApiKey: boolean;
}

/** Top-level domains and domains reserved for documentation and testing (RFC 2606 and RFC 6761). Seeded and test accounts use them, and mail to them only bounces. */
const RESERVED_SUFFIXES = [
  '.test',
  '.example',
  '.invalid',
  '.localhost',
  'example.com',
  'example.org',
  'example.net',
  'localhost',
];

/** True when the address can never receive mail: it is malformed, or its domain is reserved for documentation and testing. */
export function isUndeliverableAddress(address: string): boolean {
  const at = address.lastIndexOf('@');
  if (at < 1) return true;
  const domain = address
    .slice(at + 1)
    .trim()
    .toLowerCase();
  if (!domain) return true;
  return RESERVED_SUFFIXES.some(
    (suffix) =>
      domain === suffix ||
      domain.endsWith(suffix.startsWith('.') ? suffix : `.${suffix}`),
  );
}

export function decideMailDelivery(
  env: MailEnvironment,
  recipient: string,
): MailDelivery {
  const production = env.nodeEnv === 'production';
  const development = env.nodeEnv === 'development';
  const undeliverable = isUndeliverableAddress(recipient);

  if (production) return undeliverable || !env.hasApiKey ? 'drop' : 'send';
  // Development sends as production does; anything else (tests, no NODE_ENV) only logs.
  return development && env.hasApiKey && !undeliverable ? 'send' : 'log';
}

/** Escapes text for use inside HTML, so a name, a title, or a note typed by a person cannot add markup or links to a message. */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
