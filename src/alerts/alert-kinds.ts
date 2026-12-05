/**
 * Every alert an operator can be sent, with the panel page that shows more and how often it is said again while it lasts. Each alert names what happened in plain words and links to that page; it never carries a person's name or address, a title someone wrote, a key, or a secret.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export interface AlertKind {
  /** What is wrong, as the start of a sentence: "The database". */
  subject: string;
  /** The admin page (under https://admin.<domain>) that shows more. */
  page: string;
  /** How long after an alert the same one may be sent again while it lasts. */
  repeatMs: number;
}

export const ALERT_KINDS = {
  'dependency.database': {
    subject: 'The database',
    page: '/system',
    repeatMs: HOUR,
  },
  'dependency.redis': { subject: 'Redis', page: '/system', repeatMs: HOUR },
  'dependency.bucket': {
    subject: 'The storage bucket',
    page: '/system',
    repeatMs: HOUR,
  },
  'dependency.ai': {
    subject: 'The AI service',
    page: '/system',
    repeatMs: HOUR,
  },
  'dependency.mail': {
    subject: 'The mail provider',
    page: '/mail',
    repeatMs: HOUR,
  },
  'papers.failing': {
    subject: 'Paper reads',
    page: '/operations',
    repeatMs: HOUR,
  },
  'recordings.failing': {
    subject: 'Recordings',
    page: '/operations',
    repeatMs: HOUR,
  },
  'storage.gave_up': {
    subject: 'Storage deletions',
    page: '/operations',
    repeatMs: 24 * HOUR,
  },
  'stripe.webhook': {
    subject: 'Stripe webhook events',
    page: '/billing',
    repeatMs: 6 * HOUR,
  },
  'mail.bounces': {
    subject: 'Mail bounces',
    page: '/mail',
    repeatMs: 24 * HOUR,
  },
  'mail.complaints': {
    subject: 'Spam reports',
    page: '/mail',
    repeatMs: 24 * HOUR,
  },
  'config.missing': {
    subject: 'Required settings',
    page: '/system',
    repeatMs: 24 * HOUR,
  },
} satisfies Record<string, AlertKind>;

export type AlertKindId = keyof typeof ALERT_KINDS;

export const ALERT_KIND_IDS = Object.keys(ALERT_KINDS) as AlertKindId[];

/** How often the checks run, on whichever copy of the server takes the turn. */
export const SWEEP_MS = 5 * MINUTE;

/** Reads that failed within this window count towards a burst. */
export const BURST_WINDOW_MS = 30 * MINUTE;
/** Paper reads failed within the window that make a burst. */
export const PAPER_BURST = 5;
/** Recordings failed within the window that make a burst. */
export const RECORDING_BURST = 3;

/** Mail is judged over the last day, once at least this many messages were sent in it, against the limits Resend asks senders to stay under. */
export const MAIL_WINDOW_MS = 24 * HOUR;
export const MAIL_MIN_SENT = 50;
export const BOUNCE_LIMIT = 0.04;
export const COMPLAINT_LIMIT = 0.0008;
