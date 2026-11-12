import type { Prisma } from '../../generated/prisma/client';
import type { PrismaService } from '../prisma/prisma.service';

/**
 * What the server writes down about its own background work so the operators' panel can say when it last happened: the last Stripe webhook event (its type, when it came, and whether it was handled, never its payload) and the last run of the trash purge (when, and what it removed), and the last alert posted to the operators' webhook (which, when, and whether it arrived). Each is one row of platform_settings, overwritten each time, so it costs one small write and never grows. A failure to write one is never allowed to fail the work it describes.
 */

export const STRIPE_LAST_EVENT = 'stripe_last_event';
export const TRASH_LAST_PURGE = 'trash_last_purge';
export const ALERT_LAST_DELIVERY = 'alert_last_delivery';

export interface StripeEventRecord {
  type: string;
  /** When Stripe made the event. */
  created_at: string | null;
  received_at: string;
  outcome: 'handled' | 'failed';
}

export interface PurgeRecord {
  at: string;
  /** Items of each kind deleted for good from the trash. */
  deleted: Record<string, number>;
  messages: number;
  /** Abandoned upload addresses looked at. */
  uploads: number;
  /** Stored objects removed, kept (still pointed at), and queued for another try, in this run and its retries together. */
  removed: number;
  kept: number;
  queued: number;
}

/** The last message posted to ALERT_WEBHOOK_URL: which alert, whether it was the first word, a reminder, or the all-clear, and whether the webhook took it. Never the text or the address. */
export interface AlertDeliveryRecord {
  at: string;
  kind: string;
  phase: 'alert' | 'reminder' | 'resolved';
  delivered: boolean;
  /** The webhook's HTTP status, or null when it never answered. */
  status: number | null;
}

type Db = Pick<PrismaService, 'platformSetting'>;

async function write(db: Db, key: string, value: object) {
  const json = value as Prisma.InputJsonValue;
  await db.platformSetting.upsert({
    where: { key },
    create: { key, value: json },
    update: { value: json },
  });
}

/** Never throws: the record is for the panel, and the event or the run it describes has already happened. */
export async function recordWatch(
  db: Db,
  key:
    | typeof STRIPE_LAST_EVENT
    | typeof TRASH_LAST_PURGE
    | typeof ALERT_LAST_DELIVERY,
  value: StripeEventRecord | PurgeRecord | AlertDeliveryRecord,
): Promise<void> {
  try {
    await write(db, key, value);
  } catch {
    // The panel shows the last record it has; nothing else depends on this row.
  }
}

/** The record under `key`, or null when nothing has been written yet. */
export async function readWatch<T>(db: Db, key: string): Promise<T | null> {
  const row = await db.platformSetting
    .findUnique({ where: { key } })
    .catch(() => null);
  return row?.value && typeof row.value === 'object'
    ? (row.value as unknown as T)
    : null;
}
