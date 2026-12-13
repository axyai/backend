import { Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '../../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  MAIL_EVENT_DAYS,
  MAIL_EVENT_TYPES,
  type MailEventType,
} from '../common/email/mail-events.service';
import type { ActionResult } from './admin-actions.service';

const DAY = 86_400_000;

/** The first moment of the UTC day `days - 1` days ago, so a window of 30 days holds today and the 29 before it. */
function windowStart(days: number, now: number): Date {
  const start = new Date(now - (days - 1) * DAY);
  start.setUTCHours(0, 0, 0, 0);
  return start;
}

const isType = (value: unknown): value is MailEventType =>
  typeof value === 'string' &&
  (MAIL_EVENT_TYPES as readonly string[]).includes(value);

/** A share of a whole as a fraction, or null when there is nothing to divide by. */
const share = (part: number, whole: number) =>
  whole > 0 ? Math.round((part / whole) * 10_000) / 10_000 : null;

/**
 * The operators' Mail page: what Resend reported about the mail Axya sent (MailEventsService keeps it from the webhook), as counts, rates, a series by day, a searchable list of events, and the addresses mail is held back from, which an operator can lift.
 */
@Injectable()
export class AdminMailService {
  now = () => Date.now();

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  /** Counts by kind over the last `days` days, the rates an operator watches, a per-day series of sent, delivered, and bounced, and whether the webhook is set up and when it last spoke. */
  async summary(days: number) {
    const since = windowStart(days, this.now());
    const [byType, perDay, last, suppressed] = await Promise.all([
      this.prisma.emailEvent.groupBy({
        by: ['type'],
        where: { occurred_at: { gte: since } },
        _count: { _all: true },
      }),
      this.prisma.$queryRaw<{ day: string; type: string; n: bigint }[]>(
        Prisma.sql`SELECT to_char(date_trunc('day', occurred_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS day, type, count(*) AS n FROM email_events WHERE occurred_at >= ${since} AND type IN ('sent', 'delivered', 'bounced') GROUP BY 1, 2`,
      ),
      this.prisma.emailEvent.findFirst({
        orderBy: { received_at: 'desc' },
        select: { received_at: true },
      }),
      this.prisma.emailSuppression.count(),
    ]);
    const counts = Object.fromEntries(
      MAIL_EVENT_TYPES.map((type) => [type, 0]),
    ) as Record<MailEventType, number>;
    for (const row of byType)
      if (isType(row.type)) counts[row.type] = row._count._all;

    const series = new Map<
      string,
      { sent: number; delivered: number; bounced: number }
    >();
    const start = since.getTime();
    for (let i = 0; i < days; i++)
      series.set(new Date(start + i * DAY).toISOString().slice(0, 10), {
        sent: 0,
        delivered: 0,
        bounced: 0,
      });
    for (const row of perDay) {
      const day = series.get(row.day);
      if (
        day &&
        (row.type === 'sent' ||
          row.type === 'delivered' ||
          row.type === 'bounced')
      )
        day[row.type] = Number(row.n);
    }

    return {
      days,
      webhook_configured: !!this.config
        .get<string>('RESEND_WEBHOOK_SECRET')
        ?.trim(),
      last_event_at: last?.received_at ?? null,
      kept_days: MAIL_EVENT_DAYS,
      counts,
      rates: {
        delivered: share(counts.delivered, counts.sent),
        bounced: share(counts.bounced, counts.sent),
        complained: share(counts.complained, counts.delivered),
        opened: share(counts.opened, counts.delivered),
      },
      suppressed,
      series: [...series].map(([day, value]) => ({ day, ...value })),
    };
  }

  /** Events newest first, filtered by kind and by part of the address or subject. */
  async events(query: {
    type?: string;
    q?: string;
    page: number;
    limit: number;
  }) {
    const q = query.q?.trim().slice(0, 200);
    const where: Prisma.EmailEventWhereInput = {
      ...(isType(query.type) ? { type: query.type } : {}),
      ...(q
        ? {
            OR: [
              { recipient: { contains: q.toLowerCase() } },
              { subject: { contains: q, mode: 'insensitive' } },
            ],
          }
        : {}),
    };
    const [total, rows] = await Promise.all([
      this.prisma.emailEvent.count({ where }),
      this.prisma.emailEvent.findMany({
        where,
        orderBy: { occurred_at: 'desc' },
        skip: (query.page - 1) * query.limit,
        take: query.limit,
        select: {
          id: true,
          email_id: true,
          type: true,
          recipient: true,
          subject: true,
          detail: true,
          occurred_at: true,
        },
      }),
    ]);
    return { total, page: query.page, limit: query.limit, events: rows };
  }

  /** The addresses mail is held back from, newest first, with the account each belongs to when there is one. */
  async suppressions(query: { q?: string; page: number; limit: number }) {
    const q = query.q?.trim().toLowerCase().slice(0, 200);
    const where: Prisma.EmailSuppressionWhereInput = q
      ? { address: { contains: q } }
      : {};
    const [total, rows] = await Promise.all([
      this.prisma.emailSuppression.count({ where }),
      this.prisma.emailSuppression.findMany({
        where,
        orderBy: { created_at: 'desc' },
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      }),
    ]);
    const people = rows.length
      ? await this.prisma.user.findMany({
          where: {
            email: { in: rows.map((row) => row.address), mode: 'insensitive' },
          },
          select: { id: true, email: true, username: true },
        })
      : [];
    const byAddress = new Map(
      people.map((person) => [person.email.toLowerCase(), person]),
    );
    return {
      total,
      page: query.page,
      limit: query.limit,
      suppressions: rows.map((row) => {
        const person = byAddress.get(row.address);
        return {
          ...row,
          person: person ? { id: person.id, username: person.username } : null,
        };
      }),
    };
  }

  /** Lets mail go to an address again. */
  async lift(address: string): Promise<ActionResult<{ lifted: true }>> {
    const key = address.trim().toLowerCase();
    const row = await this.prisma.emailSuppression.findUnique({
      where: { address: key },
    });
    if (!row) throw new NotFoundException('That address is not held back.');
    await this.prisma.emailSuppression.delete({ where: { address: key } });
    return {
      result: { lifted: true },
      target: { type: 'mail', id: key, label: key },
      before: { reason: row.reason, detail: row.detail },
      after: null,
    };
  }
}
