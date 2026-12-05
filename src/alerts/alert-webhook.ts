/**
 * Posting one alert to ALERT_WEBHOOK_URL, an incoming webhook of Slack, Discord, or anything that takes the same JSON. The shape is chosen by the address's host: Slack reads `text`, Discord reads `content` (with every mention turned off, so an alert can never ping a channel), and any other host is sent both fields, which both of them accept. The address is a secret (anyone holding it can post to the channel), so it is never logged, shown, or put in an error.
 */

export type WebhookKind = 'slack' | 'discord' | 'webhook';

/** Discord refuses a message over 2,000 characters; every alert is far shorter, and this keeps it so. */
const MAX_TEXT = 1_900;

const TIMEOUT_MS = 10_000;

/** Which service the address belongs to, or null when it is not an address a webhook can be at (HTTPS, or plain HTTP outside production for a local stand-in). */
export function webhookKind(
  url: string | undefined | null,
  production = process.env.NODE_ENV === 'production',
): WebhookKind | null {
  if (!url?.trim()) return null;
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return null;
  }
  if (
    parsed.protocol !== 'https:' &&
    (production || parsed.protocol !== 'http:')
  )
    return null;
  const host = parsed.hostname.toLowerCase();
  if (host === 'hooks.slack.com' || host.endsWith('.slack.com')) return 'slack';
  if (
    /(^|\.)discord(app)?\.com$/.test(host) &&
    parsed.pathname.startsWith('/api/webhooks/')
  )
    return 'discord';
  return 'webhook';
}

/** The JSON body for one alert. */
export function webhookBody(kind: WebhookKind, text: string) {
  const body = text.slice(0, MAX_TEXT);
  if (kind === 'slack') return { text: body };
  if (kind === 'discord')
    return { content: body, allowed_mentions: { parse: [] as string[] } };
  return { text: body, content: body };
}

export interface Delivery {
  ok: boolean;
  /** The webhook's HTTP status, or null when it never answered. */
  status: number | null;
}

export type Poster = (url: string, body: object) => Promise<Delivery>;

/** POSTs the body with a ten-second deadline. Never throws: a failed post is the caller's to note, and the alert is tried again at its next period. */
export const postJson: Poster = async (url, body) => {
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: 'error',
    });
    return { ok: response.ok, status: response.status };
  } catch {
    return { ok: false, status: null };
  }
};
