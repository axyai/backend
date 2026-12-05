import { Injectable, Logger } from '@nestjs/common';
import { redactSecrets } from '../ai/ai-secrets';
import { siteUrls } from '../common/site';
import {
  ALERT_LAST_DELIVERY,
  readWatch,
  recordWatch,
  type AlertDeliveryRecord,
} from '../common/watch-records';
import type { AlertState } from '../../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { RedisCommands } from '../yjs/redis-pubsub';
import { ALERT_KINDS, SWEEP_MS, type AlertKindId } from './alert-kinds';
import {
  postJson,
  webhookBody,
  webhookKind,
  type Delivery,
  type Poster,
  type WebhookKind,
} from './alert-webhook';

/** A right to post, taken by this copy: the first word about a condition, or a reminder once its period has passed. */
interface Claim {
  first: boolean;
  openedAt: Date;
  /** Where the claim was taken, so a failed post can give it back there. */
  store: 'db' | 'redis' | 'memory';
}

export type RaiseResult = 'sent' | 'reminded' | 'held' | 'failed' | 'off';
export type ClearResult = 'resolved' | 'held' | 'failed' | 'off';

const SWEEP_KIND = 'sweep';

/** "14:05 UTC" for today, "17 Nov 14:05 UTC" for an earlier day. */
function clock(at: Date, now: Date): string {
  const time = at.toISOString().slice(11, 16);
  if (at.toISOString().slice(0, 10) === now.toISOString().slice(0, 10))
    return `${time} UTC`;
  return `${at.getUTCDate()} ${at.toLocaleString('en-GB', { month: 'short', timeZone: 'UTC' })} ${time} UTC`;
}

/** "25 minutes", "3 hours", "2 days". */
function span(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 120) return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} hours`;
  return `${Math.round(hours / 24)} days`;
}

/** A detail as it may be posted: one line, no key or token, no address, cut short. */
export function plainDetail(text: string): string {
  return redactSecrets(
    text
      .replace(/\s+/g, ' ')
      .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '[email]')
      .trim(),
  ).slice(0, 300);
}

/**
 * Alerts to the operators' webhook (ALERT_WEBHOOK_URL), each sent once however many copies of the server see the same thing. A condition is raised and cleared by kind: the first copy to raise it posts the alert, a copy that raises it again after the kind's period posts a reminder, and the copy that clears it posts the all-clear. The right to post is taken with a conditional UPDATE of the kind's row in `alert_states`, so two copies can never both take it. When the database itself does not answer (the alert that matters most then), the claim is taken in Redis with SET NX when REDIS_URL is set, and otherwise in this copy's memory, where each copy may say it once.
 */
@Injectable()
export class AlertsService {
  private readonly logger = new Logger(AlertsService.name);
  private readonly memory = new Map<
    string,
    { openedAt: number; sentAt: number }
  >();
  private redisClient: RedisCommands | null | undefined;
  now: () => number = () => Date.now();
  post: Poster = postJson;

  constructor(private readonly prisma: PrismaService) {}

  private url(): string {
    return process.env.ALERT_WEBHOOK_URL?.trim() ?? '';
  }

  /** The service the webhook belongs to, or null when ALERT_WEBHOOK_URL is not set (or is not an address). */
  destination(): WebhookKind | null {
    return webhookKind(this.url());
  }

  private redis(): RedisCommands | null {
    if (this.redisClient === undefined) {
      const url = process.env.REDIS_URL?.trim();
      try {
        this.redisClient = url ? new RedisCommands(url) : null;
      } catch {
        this.redisClient = null;
      }
    }
    return this.redisClient;
  }

  /** Says that `kind` is happening, as `detail` (the rest of the sentence after the kind's subject: "is not answering: the connection timed out."). Posts the alert when this copy is the first to say so, or a reminder once the kind's period has passed; otherwise nothing. */
  async raise(kind: AlertKindId, detail: string): Promise<RaiseResult> {
    if (!this.destination()) return 'off';
    const spec = ALERT_KINDS[kind];
    const now = new Date(this.now());
    const said = plainDetail(detail);
    const claim = await this.claimRaise(kind, now, spec.repeatMs, said);
    if (!claim) return 'held';
    const link = `${siteUrls().admin}${spec.page}`;
    const text = claim.first
      ? `[Axya] ${spec.subject} ${said} ${link}`
      : `[Axya] Still happening since ${clock(claim.openedAt, now)}: ${spec.subject} ${said} ${link}`;
    const delivery = await this.send(
      kind,
      claim.first ? 'alert' : 'reminder',
      text,
    );
    if (delivery.ok) return claim.first ? 'sent' : 'reminded';
    await this.giveBack(kind, claim, now);
    return 'failed';
  }

  /** Says that `kind` is no longer happening. Posts the all-clear when an alert about it was open; otherwise nothing. */
  async clear(
    kind: AlertKindId,
    detail = 'is back to normal.',
  ): Promise<ClearResult> {
    if (!this.destination()) return 'off';
    const spec = ALERT_KINDS[kind];
    const now = new Date(this.now());
    const openedAt = await this.claimClear(kind, now);
    if (!openedAt) return 'held';
    const link = `${siteUrls().admin}${spec.page}`;
    const delivery = await this.send(
      kind,
      'resolved',
      `[Axya] Resolved after ${span(now.getTime() - openedAt.getTime())}: ${spec.subject} ${plainDetail(detail)} ${link}`,
    );
    return delivery.ok ? 'resolved' : 'failed';
  }

  /** Takes the checks' turn for the next SWEEP_MS, so one copy runs them; true when this copy took it. A database that does not answer lets every copy run them (each then claims its alerts as above). */
  async claimSweep(): Promise<boolean> {
    const now = new Date(this.now());
    try {
      await this.prisma.alertState.createMany({
        data: [{ kind: SWEEP_KIND }],
        skipDuplicates: true,
      });
      const { count } = await this.prisma.alertState.updateMany({
        where: {
          kind: SWEEP_KIND,
          OR: [
            { last_sent_at: null },
            // A little short of a full period, so a copy whose timer runs a moment early still takes its turn.
            {
              last_sent_at: { lt: new Date(now.getTime() - SWEEP_MS + 30_000) },
            },
          ],
        },
        data: { last_sent_at: now },
      });
      return count === 1;
    } catch {
      return true;
    }
  }

  /** What the System page shows: whether alerts are set up and where they go (the service, never the address), the last one posted, the ones open now, and when the checks last ran. */
  async status() {
    const destination = this.destination();
    const [last, rows] = await Promise.all([
      readWatch<AlertDeliveryRecord>(this.prisma, ALERT_LAST_DELIVERY),
      this.prisma.alertState
        .findMany({ orderBy: { opened_at: 'asc' } })
        .catch((): AlertState[] => []),
    ]);
    const sweep = rows.find((row) => row.kind === SWEEP_KIND);
    return {
      configured: destination !== null,
      destination,
      every_minutes: SWEEP_MS / 60_000,
      checked_at: destination ? (sweep?.last_sent_at ?? null) : null,
      last: last
        ? {
            ...last,
            subject:
              ALERT_KINDS[last.kind as AlertKindId]?.subject ?? last.kind,
          }
        : null,
      open: rows
        .filter((row) => row.open && row.kind in ALERT_KINDS)
        .map((row) => ({
          kind: row.kind,
          subject: ALERT_KINDS[row.kind as AlertKindId].subject,
          summary: row.summary,
          since: row.opened_at,
          last_sent_at: row.last_sent_at,
        })),
    };
  }

  private async send(
    kind: AlertKindId,
    phase: AlertDeliveryRecord['phase'],
    text: string,
  ): Promise<Delivery> {
    const url = this.url();
    const target = webhookKind(url);
    const delivery: Delivery = target
      ? await this.post(url, webhookBody(target, text))
      : { ok: false, status: null };
    if (!delivery.ok)
      // Never the address: it is the webhook's secret.
      this.logger.warn(
        `The alert webhook did not take the ${kind} ${phase} (${delivery.status ?? 'no answer'}).`,
      );
    await recordWatch(this.prisma, ALERT_LAST_DELIVERY, {
      at: new Date(this.now()).toISOString(),
      kind,
      phase,
      delivered: delivery.ok,
      status: delivery.status,
    });
    return delivery;
  }

  private async claimRaise(
    kind: AlertKindId,
    now: Date,
    repeatMs: number,
    summary: string,
  ): Promise<Claim | null> {
    try {
      await this.prisma.alertState.createMany({
        data: [{ kind }],
        skipDuplicates: true,
      });
      const first = await this.prisma.alertState.updateMany({
        where: { kind, open: false },
        data: { open: true, opened_at: now, last_sent_at: now, summary },
      });
      if (first.count === 1) return { first: true, openedAt: now, store: 'db' };
      const again = await this.prisma.alertState.updateMany({
        where: {
          kind,
          open: true,
          OR: [
            { last_sent_at: null },
            { last_sent_at: { lt: new Date(now.getTime() - repeatMs) } },
          ],
        },
        data: { last_sent_at: now, summary },
      });
      if (again.count !== 1) return null;
      const row = await this.prisma.alertState.findUnique({ where: { kind } });
      return { first: false, openedAt: row?.opened_at ?? now, store: 'db' };
    } catch {
      return this.claimRaiseElsewhere(kind, now, repeatMs);
    }
  }

  /** The claim without the database: in Redis when it is set and answers, else in this copy's memory. */
  private async claimRaiseElsewhere(
    kind: AlertKindId,
    now: Date,
    repeatMs: number,
  ): Promise<Claim | null> {
    const redis = this.redis();
    if (redis) {
      try {
        const open = `axya:alert:${kind}`;
        const sent = `axya:alert:${kind}:sent`;
        const at = String(now.getTime());
        const first = await redis.command(['SET', open, at, 'NX']);
        if (first !== null) {
          await redis.command(['SET', sent, at, 'PX', String(repeatMs)]);
          return { first: true, openedAt: now, store: 'redis' };
        }
        const again = await redis.command([
          'SET',
          sent,
          at,
          'NX',
          'PX',
          String(repeatMs),
        ]);
        if (again === null) return null;
        const since = Number(String(await redis.command(['GET', open])));
        return {
          first: false,
          openedAt: new Date(Number.isFinite(since) ? since : now.getTime()),
          store: 'redis',
        };
      } catch {
        // Neither the database nor Redis: this copy decides alone below.
      }
    }
    const held = this.memory.get(kind);
    const time = now.getTime();
    if (!held) {
      this.memory.set(kind, { openedAt: time, sentAt: time });
      return { first: true, openedAt: now, store: 'memory' };
    }
    if (time - held.sentAt < repeatMs) return null;
    held.sentAt = time;
    return { first: false, openedAt: new Date(held.openedAt), store: 'memory' };
  }

  /** A post that failed gives its claim back, so the next check tries again: a first alert reopens as not yet said, a reminder as due. */
  private async giveBack(kind: AlertKindId, claim: Claim, now: Date) {
    try {
      if (claim.store === 'db')
        await this.prisma.alertState.updateMany({
          where: { kind, last_sent_at: now },
          data: claim.first
            ? { open: false, last_sent_at: null }
            : { last_sent_at: null },
        });
      else if (claim.store === 'redis') {
        const redis = this.redis();
        if (claim.first) await redis?.command(['DEL', `axya:alert:${kind}`]);
        await redis?.command(['DEL', `axya:alert:${kind}:sent`]);
      } else if (claim.first) this.memory.delete(kind);
      else {
        const held = this.memory.get(kind);
        if (held) held.sentAt = 0;
      }
    } catch {
      // The claim stands; the reminder comes at the kind's next period instead.
    }
  }

  /** When the open alert began, if this copy is the one to close it; null when nothing was open. A claim taken without the database is closed where it was taken. */
  private async claimClear(kind: AlertKindId, now: Date): Promise<Date | null> {
    let fromDb: Date | null = null;
    try {
      const row = await this.prisma.alertState.findUnique({ where: { kind } });
      if (row?.open) {
        const { count } = await this.prisma.alertState.updateMany({
          where: { kind, open: true },
          data: { open: false, cleared_at: now },
        });
        if (count === 1) fromDb = row.opened_at ?? now;
      }
    } catch {
      // The database does not answer: only a claim taken elsewhere can be closed.
    }
    const fromElsewhere = await this.clearElsewhere(kind, !fromDb);
    return fromDb ?? fromElsewhere;
  }

  /** Closes a claim taken in Redis or memory; answers when it began, unless `report` is false (the database closed the same alert and says so itself). */
  private async clearElsewhere(
    kind: AlertKindId,
    report: boolean,
  ): Promise<Date | null> {
    let since: Date | null = null;
    const held = this.memory.get(kind);
    if (held) {
      this.memory.delete(kind);
      since = new Date(held.openedAt);
    }
    const redis = this.redis();
    if (redis) {
      try {
        const open = `axya:alert:${kind}`;
        const value = await redis.command(['GET', open]);
        if (value !== null) {
          const removed = await redis.command(['DEL', open, `${open}:sent`]);
          const at = Number(String(value));
          if (typeof removed === 'number' && removed > 0 && !since)
            since = new Date(Number.isFinite(at) ? at : this.now());
        }
      } catch {
        // Redis is down too; a claim left there is closed at the next check.
      }
    }
    return report ? since : null;
  }
}
